import {
	CLOSE_CODES,
	type Command,
	commandSchemas,
	commandTtlMs,
	DEDUP_WINDOW_MS,
	type Frame,
	MAX_FRAME_BYTES,
	MAX_FRAME_NODES,
	DecisionEventWire,
	withinJsonBounds,
	Counter,
	OpaqueId,
	MAX_INSTANCE_SKEW_MS,
	type OutboxEvent,
	PROTOCOL_VERSION,
	parseFrame,
	payloadHash,
	reconnectDelay,
	verifyEnvelope,
} from "@rolebook/connector-protocol";
import { z } from "zod";
import { createAuditRate, MAX_CONCURRENT_AUDIT_READS, readElapsed } from "./audit-read.js";
import { AuditStream } from "./audit.js";
import {
	advertisedGuardrails,
	advertisedPolicy,
	assertTenant,
	CommandFailure,
	capabilities,
	type RunContext,
	ORDERED,
	readTenantRoles,
	runCommand,
	tenantEnabled,
} from "./commands.js";
import { type ConsoleConnectorEvents, createEventHub, ignore } from "./events.js";
import { fitHello } from "./hello-size.js";
import { type ConsoleConnectorOptions, type ResolvedOptions, resolveOptions } from "./options.js";

type ResultFrame = Extract<Frame, { type: "command.result" }>;
type ErrorCode = Extract<ResultFrame, { ok: false }>["error"]["code"];

/** Close codes after which reconnecting cannot succeed without a configuration change. */
const TERMINAL: ReadonlySet<number> = new Set([
	CLOSE_CODES.AUTHENTICATION_FAILED,
	CLOSE_CODES.WRONG_ENVIRONMENT,
	CLOSE_CODES.REPLACED,
	CLOSE_CODES.UNSUPPORTED_VERSION,
]);
const MAX_CONCURRENT_READS = 16;
/** A connection that stayed open this long resets the backoff attempt counter. */
const STABLE_CONNECTION_MS = 60_000;
/**
 * Commands one connection has sent that are not answered yet, verification included. A connection
 * that sends more is closed instead of holding more work; its queued commands that have not started
 * are dropped, and the console redelivers them on the next connection.
 */
export const MAX_PENDING_COMMANDS = 64;
export { MAX_PENDING_BYTES } from "./options.js";
/** Commands queued or running across every connection of this process. */
export const MAX_QUEUED_COMMANDS = MAX_PENDING_COMMANDS + MAX_PENDING_COMMANDS / 2;
/** How often admissions nobody will finish are given their final state. */
const SWEEP_MS = 10_000;
/** Envelope IDs remembered for duplicate detection, reads and changes apart. */
export const MAX_DEDUP_ENTRIES = 4_096;

function countJsonNodes(value: unknown): number {
	if (value === null || typeof value !== "object") return 1;
	let count = 1;
	for (const child of Object.values(value))
		count += countJsonNodes(child) + (Array.isArray(value) ? 0 : 1);
	return count;
}
function closeIdle(target: WebSocket) {
	target.close(CLOSE_CODES.IDLE_TIMEOUT);
}

/** Local state could not be read for `hello`; close and retry rather than advertise a guess. */
function closeUnavailable(target: WebSocket) {
	target.close(CLOSE_CODES.SHUTTING_DOWN);
}

export interface ConsoleConnector {
	/** Open the outbound connection. Resolves once the first socket is open; rejects if it fails. */
	start(): Promise<void>;
	/** Close the connection, stop reconnecting and wait for commands already running. */
	stop(): Promise<void>;
	readonly events: ConsoleConnectorEvents;
	/** Highest number of state-changing commands that ran at once; always 1 when serialized. */
	readonly maxConcurrentMutations: number;
	sendDecisionEvents(
		tenantId: string,
		events: readonly import("@rolebook/core").DecisionEvent[],
		droppedSinceLastBatch?: number,
	): Promise<void>;
}

interface DedupEntry {
	readonly hash: string;
	/**
	 * The envelope's signed expiry; for a change, no later than the admission's own expiry. A token
	 * is released only until then.
	 */
	expires: number;
	/** The connection this envelope's result goes to. */
	target: WebSocket;
	running: boolean;
	completedAt?: number;
	/** A change's definitive result, without any invitation token. */
	result?: ResultFrame | undefined;
	/** A result with an invitation token that no open connection accepted yet. */
	kept?: ResultFrame | undefined;
	keptTimer?: ReturnType<typeof setTimeout> | undefined;
}

/** Commands received on one connection and not yet answered. */
interface Load {
	count: number;
	bytes: number;
}

/**
 * Connect this application to Rolebook Console. The connector dials out; it opens no port. Each
 * command is verified, bound to this environment and its tenant, deduplicated, and run through
 * the application's own Sharing instance in the application's database.
 */
export function createConsoleConnector(input: ConsoleConnectorOptions): ConsoleConnector {
	const options: ResolvedOptions = resolveOptions(input);
	const hub = createEventHub();
	// Reads and changes are deduplicated apart, so a flood of reads never evicts a change.
	const readCache = new Map<string, DedupEntry>();
	const changes = new Map<string, DedupEntry>();
	const loads = new WeakMap<WebSocket, Load>();
	const work = new Set<Promise<unknown>>();
	let socket: WebSocket | undefined;
	let stopped = true;
	let attempt = 0;
	let reads = 0;
	/** Of `reads`, the `audit.list` commands. */
	let auditReads = 0;
	const auditRate = createAuditRate();
	let mutating = 0;
	let maxMutating = 0;
	let mutationTail: Promise<unknown> = Promise.resolve();
	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	let sweepTimer: ReturnType<typeof setInterval> | undefined;
	/** Set once a console accepted this instance's `hello`, clock included. */
	let synced = false;
	/** Give admissions nobody will finish their final state, once this instance's clock was accepted. */
	function sweep() {
		const at = now();
		if (synced && Number.isFinite(at))
			void options.state.sweep(at, MAX_INSTANCE_SKEW_MS).catch(ignore);
	}
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	const audit =
		options.audit && options.auditSettings
			? new AuditStream(
					options.audit,
					options.auditSettings,
					(sent, acknowledged, reason) =>
						hub.emit({ type: "audit", sent, acknowledged, ...(reason ? { reason } : {}) }),
					options.isTenantEnabled,
					options.environmentId,
					options.random,
				)
			: undefined;

	const now = () => options.clock().getTime();

	let negotiated: WebSocket | undefined;
	let primary = false;
	let pending: { batchId: string; finish: (error?: Error) => void } | undefined;
	let publishing = false;
	async function sendDecisionEvents(
		tenantId: string,
		events: readonly import("@rolebook/core").DecisionEvent[],
		droppedSinceLastBatch = 0,
	) {
		const target = socket;
		if (!target || negotiated !== target || !primary || publishing)
			throw new Error("Decision delivery unavailable");
		OpaqueId.parse(tenantId);
		if (!Array.isArray(events) || events.length === 0)
			throw new RangeError("Decision delivery requires events");
		Counter.parse(droppedSinceLastBatch);
		publishing = true;
		try {
			const validated: DecisionEventWire[] = [];
			const eventCount = events.length;
			for (let index = 0; index < eventCount; index++) {
				const event = DecisionEventWire.parse(events[index]);
				if (event.tenantId !== tenantId) throw new TypeError("Decision tenant mismatch");
				validated.push(event);
			}
			let offset = 0;
			while (offset < validated.length) {
				const frame = {
					type: "decision.batch" as const,
					v: 1 as const,
					batchId: crypto.randomUUID(),
					tenantId,
					events: [] as DecisionEventWire[],
					droppedSinceLastBatch: offset === 0 ? droppedSinceLastBatch : 0,
				};
				let bytes = Buffer.byteLength(JSON.stringify(frame));
				// Count nodes once per event. The fixed envelope includes its empty events array.
				let nodes = countJsonNodes(frame);
				while (offset < validated.length && frame.events.length < 500) {
					const event = validated[offset] as DecisionEventWire;
					const json = JSON.stringify(event);
					const size = Buffer.byteLength(json) + (frame.events.length ? 1 : 0);
					const count = countJsonNodes(event);
					if (bytes + size > MAX_FRAME_BYTES || nodes + count > MAX_FRAME_NODES) break;
					bytes += size;
					nodes += count;
					frame.events.push(event);
					offset++;
				}
				if (!frame.events.length || !withinJsonBounds(JSON.stringify(frame)))
					throw new RangeError("Decision frame exceeds bounds");
				if (
					!(await tenantEnabled(options, tenantId)) ||
					socket !== target ||
					negotiated !== target ||
					!primary
				)
					throw new Error("Decision delivery unavailable");
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(
						() => finish(new Error("Decision acknowledgement timed out")),
						options.commandTimeoutMs,
					);
					const finish = (error?: Error) => {
						clearTimeout(timer);
						pending = undefined;
						if (error) reject(error);
						else resolve();
					};
					pending = { batchId: frame.batchId, finish };
					try {
						if (!send(frame, target)) finish(new Error("Decision delivery unavailable"));
					} catch {
						finish(new Error("Decision delivery failed"));
					}
				});
			}
		} finally {
			publishing = false;
		}
	}
	function resetDecisions() {
		negotiated = undefined;
		primary = false;
		pending?.finish(new Error("Decision session ended"));
	}
	function send(frame: Frame, target: WebSocket | undefined = socket): boolean {
		if (target?.readyState !== options.WebSocket.OPEN) return false;
		target.send(JSON.stringify(frame));
		return true;
	}

	function armIdle(target: WebSocket) {
		clearTimeout(idleTimer);
		idleTimer = setTimeout(closeIdle, options.idleTimeoutMs, target);
	}

	async function hello(target: WebSocket) {
		// The tenant approvals are taken last, right before the frame is sent.
		const offered = capabilities(options);
		const [activePolicy, highestAppliedSeq, activeGuardrails] = await Promise.all([
			advertisedPolicy(options),
			options.state.highestCommittedSeq(),
			// Reported exactly when the capability is advertised; the protocol refuses one without
			// the other.
			offered.includes("guardrails") ? advertisedGuardrails(options) : undefined,
		]);
		const tenantRoles = await readTenantRoles(options);
		const frame = fitHello({
			type: "hello",
			v: PROTOCOL_VERSION,
			environmentId: options.environmentId,
			serviceKey: options.serviceKey,
			instanceId: options.instanceId,
			connector: options.connector,
			runtime: process.versions.bun
				? `Bun ${process.versions.bun}`
				: `Node ${process.versions.node}`,
			capabilities: offered,
			schema: options.schema,
			activePolicy,
			tenantRoles,
			...(activeGuardrails === undefined ? {} : { activeGuardrails }),
			highestAppliedSeq,
			signingKids: options.signingKeys.map((key) => key.kid),
			clock: options.clock().toISOString(),
		});
		// No hello fits a frame: the console would refuse every attempt with 4400, so the connector
		// stops instead of reconnecting forever.
		if (frame === undefined) return halt(target, CLOSE_CODES.BAD_FRAME);
		send(frame, target);
	}

	/** Stop for good from this side, reporting `code`, as a terminal close from the console does. */
	function halt(target: WebSocket, code: number) {
		stopped = true;
		clearTimeout(reconnectTimer);
		clearTimeout(idleTimer);
		audit?.pause();
		resetDecisions();
		if (socket === target) socket = undefined;
		hub.emit({ type: "disconnected", code });
		hub.emit({ type: "halted", code });
		target.close(CLOSE_CODES.NORMAL);
	}

	function connect(): WebSocket | undefined {
		if (stopped) return undefined;
		const target = new options.WebSocket(options.url);
		socket = target;
		// Set only once this socket opens: a connection that never opened is never stable.
		let openedAt: number | undefined;
		target.addEventListener("open", () => {
			openedAt = now();
			armIdle(target);
			hello(target).catch(closeUnavailable.bind(undefined, target));
		});
		target.addEventListener("message", (event) => {
			if (socket !== target) return;
			armIdle(target);
			const data = event.data;
			if (typeof data !== "string" || Buffer.byteLength(data) > MAX_FRAME_BYTES) {
				hub.emit({ type: "frame_rejected", reason: "oversized" });
				target.close(CLOSE_CODES.BAD_FRAME);
				return;
			}
			let frame: Frame;
			try {
				frame = parseFrame(data);
			} catch {
				// Unknown frame, command, version or field: refuse the whole connection.
				hub.emit({ type: "frame_rejected", reason: "malformed" });
				target.close(CLOSE_CODES.BAD_FRAME);
				return;
			}
			receive(frame, target, Buffer.byteLength(data));
		});
		target.addEventListener("close", (event) => {
			if (socket !== target) return;
			socket = undefined;
			resetDecisions();
			clearTimeout(idleTimer);
			audit?.pause();
			if (stopped) return;
			if (TERMINAL.has(event.code)) {
				stopped = true;
				hub.emit({ type: "disconnected", code: event.code });
				hub.emit({ type: "halted", code: event.code });
				return;
			}
			if (openedAt !== undefined && now() - openedAt >= STABLE_CONNECTION_MS) attempt = 0;
			const delay = reconnectDelay(Math.min(attempt++, 32), options.random);
			hub.emit({ type: "disconnected", code: event.code, retryInMs: Math.round(delay) });
			reconnectTimer = setTimeout(connect, delay);
		});
		target.addEventListener("error", ignore);
		return target;
	}

	function setPrimary(value: boolean, target: WebSocket) {
		primary = value;
		if (!primary) pending?.finish(new Error("Decision publisher lost primary"));
		if (!audit) return;
		if (value)
			audit.resume((batchId: string, events: OutboxEvent[]) =>
				send({ type: "audit.batch", v: 1, batchId, events, pending: null }, target),
			);
		else audit.pause();
	}

	function receive(frame: Frame, target: WebSocket, bytes: number) {
		switch (frame.type) {
			case "ping":
				send({ type: "pong", v: 1, nonce: frame.nonce }, target);
				return;
			case "hello.ok":
				// The console accepted this instance's clock; sweeping may judge others by it.
				if (!synced) {
					synced = true;
					sweep();
				}
				negotiated =
					options.enableDecisionEvents === true && frame.decisionEvents === true
						? target
						: undefined;
				setPrimary(frame.primary, target);
				hub.emit({ type: "connected", primary: frame.primary });
				return;
			case "primary":
				setPrimary(frame.primary, target);
				return;
			case "decision.ack":
			case "decision.nack":
				if (negotiated === target && pending?.batchId === frame.batchId)
					pending.finish(frame.type === "decision.nack" ? new Error(frame.reason) : undefined);
				return;
			case "audit.ack":
				audit?.acknowledge(frame.batchId);
				return;
			case "audit.nack":
				audit?.reject(frame.batchId, frame.reason);
				return;
			case "command": {
				// The bound is per connection: work from a closed connection is not counted here.
				let load = loads.get(target);
				if (!load) {
					load = { count: 0, bytes: 0 };
					loads.set(target, load);
				}
				if (load.count >= MAX_PENDING_COMMANDS || load.bytes + bytes > options.maxPendingBytes) {
					hub.emit({ type: "frame_rejected", reason: "overloaded" });
					target.close(CLOSE_CODES.TOO_MANY_CONNECTIONS);
					return;
				}
				// Across connections, queued work is bounded too: a connection that would add to a
				// backlog left by earlier ones is closed the same way.
				if (work.size >= MAX_QUEUED_COMMANDS) {
					hub.emit({ type: "frame_rejected", reason: "overloaded" });
					target.close(CLOSE_CODES.TOO_MANY_CONNECTIONS);
					return;
				}
				const counted = load;
				counted.count++;
				counted.bytes += bytes;
				const ordered = ORDERED.has(frame.name);
				const task = ordered
					? mutationTail.then(() => accept(frame, target))
					: accept(frame, target);
				if (ordered) mutationTail = task.catch(ignore);
				work.add(task);
				void task.catch(ignore).finally(() => {
					counted.count--;
					counted.bytes -= bytes;
					work.delete(task);
				});
				return;
			}
			case "bye":
				return;
			default:
				// A frame only a connector sends is a protocol violation from the console.
				target.close(CLOSE_CODES.BAD_FRAME);
		}
	}

	function failure(
		frame: Command,
		code: ErrorCode,
		retryable = false,
		details?: unknown,
		message: string = code,
	): ResultFrame {
		return {
			type: "command.result",
			v: 1,
			envelopeId: frame.id,
			ok: false,
			error: {
				code,
				message,
				retryable,
				...(details === undefined ? {} : { details: z.json().parse(details) }),
			},
		};
	}

	async function accept(frame: Command, target: WebSocket) {
		// Work queued from a connection that has since closed is not started: the console
		// redelivers it on the next connection.
		if (socket !== target) return;
		const verified = await verifyEnvelope(frame, options.signingKeys, {
			environmentId: options.environmentId,
			now: options.clock(),
		});
		// An expired change is still signed and bound; it may only learn of its own recorded
		// outcome, which the execute path answers from its admission.
		const resumable =
			!verified.ok && verified.code === "COMMAND_EXPIRED" && frame.name === "sharing.execute";
		if (!verified.ok && !resumable) {
			send(failure(frame, verified.code), target);
			hub.emit({ type: "command", name: frame.name, outcome: "refused", code: verified.code });
			// A peer that sends a command no configured key signed is not the console. Each such
			// frame was parsed in full before it could be refused, so answering and staying
			// connected lets whoever holds the endpoint keep the host's event loop busy without a
			// signing key. The connection is dropped and the ordinary reconnect backoff applies.
			if (verified.code === "BAD_SIGNATURE" || verified.code === "UNKNOWN_KEY")
				target.close(CLOSE_CODES.BAD_FRAME);
			return;
		}
		// A signed window longer than this command's TTL is not one the console issues.
		const issued = Date.parse(frame.issuedAt);
		const expires = Date.parse(frame.expiresAt);
		if (expires <= issued || expires - issued > commandTtlMs(frame.name)) {
			send(failure(frame, "COMMAND_EXPIRED"), target);
			hub.emit({ type: "command", name: frame.name, outcome: "refused", code: "COMMAND_EXPIRED" });
			return;
		}
		const ordered = ORDERED.has(frame.name);
		const hash = payloadHash(frame);
		// The incoming ID is looked up before anything is evicted; an entry past its window is gone.
		const at = now();
		const auditFrame = frame.name === "audit.list" && options.auditReadSettings !== undefined;
		// Read beside `at`: everything from here on, the ACK included, counts as time of the command.
		const origin = auditFrame ? readElapsed() : undefined;
		// An invalid clock would make the lookups below drop completed entries of either cache.
		if (auditFrame && !Number.isFinite(at)) {
			send(failure(frame, "CLOCK_SKEW"), target);
			return;
		}
		const fresh = (cache: Map<string, DedupEntry>) => {
			const entry = cache.get(frame.id);
			if (entry?.completedAt !== undefined && !(at - entry.completedAt <= DEDUP_WINDOW_MS)) {
				forget(cache, frame.id);
				return undefined;
			}
			return entry;
		};
		const cache = ordered ? changes : readCache;
		let entry = fresh(changes) ?? fresh(readCache);
		if (entry) {
			if (entry.hash !== hash) {
				send(failure(frame, "DUPLICATE_MISMATCH"), target);
				return;
			}
			if (entry.running) {
				// Still running under the authorization of its first delivery: a duplicate is asked
				// to come back rather than handed that result.
				send(failure(frame, "BUSY", true), target);
				return;
			}
			if (entry.kept || entry.result) {
				// A stored result is released only while its tenant is still one the console may
				// see. A refusal drops a kept token; a gate that fails leaves it for a later try.
				try {
					await assertTenant(options, frame.params);
				} catch (error) {
					const refusal = error as CommandFailure;
					if (refusal.code === "TENANT_NOT_ENABLED") drop(entry);
					send(failure(frame, refusal.code, refusal.retryable), target);
					return;
				}
				// Chosen only now: a token whose deadline passed during the gate is not sent.
				const stored = (tokenLive(entry) && entry.kept) || entry.result;
				if (stored) deliver(entry, stored, target);
				return;
			}
			// Completed with nothing stored: it runs again, so every check and the durable record
			// answer it now.
		}
		// Capacity is checked before anything is remembered, so a refused delivery leaves nothing.
		if (!ordered && reads >= MAX_CONCURRENT_READS) {
			send(failure(frame, "BUSY", true), target);
			return;
		}
		if (auditFrame && auditReads >= MAX_CONCURRENT_AUDIT_READS) {
			send(failure(frame, "BUSY", true, { code: "AUDIT_READ_ACTIVE" }), target);
			return;
		}
		if (!entry) {
			prune(cache, at, ordered);
			if (cache.size >= MAX_DEDUP_ENTRIES) {
				send(failure(frame, "BUSY", true), target);
				return;
			}
		}
		if (auditFrame) {
			// Taken last, so only an admitted command pays. It is not given back, whatever follows.
			const retryAfterMs = auditRate.take(at);
			if (retryAfterMs > 0) {
				send(failure(frame, "BUSY", true, { code: "AUDIT_RATE_LIMITED", retryAfterMs }), target);
				return;
			}
		}
		if (!entry) {
			entry = { hash, expires, target, running: false };
			cache.set(frame.id, entry);
		}
		const current = entry;
		current.running = true;
		current.target = target;
		const ack: Frame = { type: "command.ack", v: 1, envelopeId: frame.id };
		if (auditFrame) {
			try {
				send(ack, target);
			} catch {
				// Nothing ran. An entry left running would answer every redelivery `BUSY`.
				forget(cache, frame.id);
				return;
			}
		} else send(ack, target);
		if (ordered) {
			mutating++;
			maxMutating = Math.max(maxMutating, mutating);
		} else reads++;
		if (auditFrame) auditReads++;
		let result: ResultFrame;
		const context: RunContext =
			origin === undefined
				? { sweep: synced }
				: { sweep: synced, admittedAt: at, admittedOrigin: origin };
		try {
			// It may have waited behind earlier changes; it does not start after its expiry.
			const value = commandSchemas[frame.name].result.parse(
				await runCommand(options, frame, expires, context),
			);
			result = {
				type: "command.result",
				v: 1,
				envelopeId: frame.id,
				ok: true,
				result: z.json().parse(value),
			};
		} catch (error) {
			result =
				error instanceof CommandFailure
					? failure(frame, error.code, error.retryable, error.details, error.message)
					: failure(frame, "INTERNAL", false, undefined, "Command failed");
		} finally {
			if (ordered) mutating--;
			else reads--;
			if (auditFrame) auditReads--;
		}
		if (auditFrame) {
			// The last check of the clock, the work window and the lookback. Nothing of the host runs
			// between it and the socket, so the events wait until the delivery was attempted.
			const closed = context.auditClose?.() ?? { at: Number.NaN };
			if (result.ok && closed.failure) {
				const { code, retryable, details } = closed.failure;
				result = failure(frame, code, retryable, details);
			}
			current.running = false;
			current.completedAt = closed.at;
			try {
				deliver(current, result, current.target);
			} finally {
				// The command's outcome, not a receipt: also when the socket is closed or `send` threw.
				report(frame, result);
				const reason = closed.diagnostic ?? context.auditReadFailure;
				if (!result.ok && reason) hub.emit({ type: "audit_read", reason });
			}
			return;
		}
		report(frame, result);
		current.running = false;
		current.completedAt = now();
		// Only a change's definitive result is stored for duplicates: one Sharing committed or
		// refused, recorded durably. Reads, desired-state commands, and any refusal of this connector
		// run again on a duplicate.
		if (context.tokenDeadline !== undefined)
			current.expires = Math.min(current.expires, context.tokenDeadline);
		if (frame.name === "sharing.execute" && result.ok) current.result = strip(result);
		if (ordered && (result.ok || result.error.details !== undefined)) {
			// A change's result, and an error that carries tenant data in its details, passes the
			// tenant check at release too, on its first delivery as on every repeat: the tenant may
			// have been disabled while Sharing or the receipt write ran. The commit stays recorded.
			try {
				await assertTenant(options, frame.params);
			} catch (error) {
				const refusal = error as CommandFailure;
				// A failing check keeps a change's successful result (and any token) for a redelivery; a
				// refusal drops it. An error and a desired-state result are not kept: a redelivery runs
				// them again, and the durable record answers.
				if (refusal.code === "TENANT_NOT_ENABLED") drop(current);
				else if (frame.name === "sharing.execute" && result.ok) keep(current, result);
				send(failure(frame, refusal.code, refusal.retryable), current.target);
				return;
			}
		}
		deliver(current, result, current.target);
	}

	function carriesToken(result: ResultFrame) {
		return (
			result.ok &&
			result.result !== null &&
			typeof result.result === "object" &&
			"invitation" in result.result
		);
	}

	/** Keep a token result, until its deadline at most, for a redelivery. */
	function keep(entry: DedupEntry, result: ResultFrame) {
		entry.kept = result;
		clearTimeout(entry.keptTimer);
		const timer = setTimeout(() => drop(entry), Math.max(0, entry.expires - now()));
		(timer as { unref?: () => void }).unref?.();
		entry.keptTimer = timer;
	}

	/**
	 * Send a result. A result carrying an invitation token that could not be handed to an open
	 * connection is kept, until its signed deadline at most, for a redelivery on the next one.
	 */
	/** Whether a kept token may still be sent: a valid clock inside the command's signed window. */
	function tokenLive(entry: DedupEntry) {
		const at = now();
		return Number.isFinite(at) && at <= entry.expires;
	}

	function deliver(entry: DedupEntry, result: ResultFrame, target: WebSocket | undefined) {
		const token = carriesToken(result);
		// A token is sent only inside the command's signed window; otherwise its receipt is.
		if (token && !tokenLive(entry)) {
			drop(entry);
			send(strip(result), target);
			return;
		}
		const sent = send(result, target);
		if (sent || !token) {
			drop(entry);
			return;
		}
		keep(entry, result);
	}

	function strip(result: ResultFrame): ResultFrame {
		if (
			!result.ok ||
			!result.result ||
			typeof result.result !== "object" ||
			!("invitation" in result.result)
		)
			return result;
		const copy = structuredClone(result);
		delete (copy.result as Record<string, unknown>).invitation;
		return copy;
	}

	function drop(entry: DedupEntry) {
		clearTimeout(entry.keptTimer);
		entry.keptTimer = undefined;
		entry.kept = undefined;
	}

	function forget(cache: Map<string, DedupEntry>, id: string) {
		const entry = cache.get(id);
		if (entry) drop(entry);
		cache.delete(id);
	}

	/**
	 * Drop completed entries past the dedup window and, for reads, the oldest beyond the cap.
	 * Change entries are kept for their whole window; when their cache is full, new changes wait.
	 */
	function prune(cache: Map<string, DedupEntry>, at: number, ordered: boolean) {
		// Map order is insertion order, so the first completed entries are the oldest.
		let excess = ordered ? 0 : cache.size - MAX_DEDUP_ENTRIES + 1;
		for (const [id, entry] of cache) {
			if (entry.completedAt === undefined) continue;
			if (excess > 0 || !(at - entry.completedAt <= DEDUP_WINDOW_MS)) {
				forget(cache, id);
				excess--;
			}
		}
	}

	function report(frame: Command, result: ResultFrame) {
		if (!result.ok) {
			hub.emit({ type: "command", name: frame.name, outcome: "failed", code: result.error.code });
			return;
		}
		if (frame.name !== "sharing.execute") {
			hub.emit({ type: "command", name: frame.name, outcome: "answered" });
			return;
		}
		const mutation = (result.result as { mutation: { ok: boolean; code: string } }).mutation;
		hub.emit({
			type: "command",
			name: frame.name,
			outcome: !mutation.ok
				? "refused"
				: mutation.code === "APPLIED"
					? "applied"
					: "already_applied",
			code: mutation.code,
		});
	}

	return {
		sendDecisionEvents,
		events: hub,
		get maxConcurrentMutations() {
			return maxMutating;
		},
		start() {
			if (!stopped) return Promise.reject(new Error("Connector already started"));
			stopped = false;
			attempt = 0;
			// Admissions whose executor stopped get their final state without waiting for a
			// redelivery.
			clearInterval(sweepTimer);
			sweepTimer = setInterval(sweep, SWEEP_MS);
			(sweepTimer as { unref?: () => void }).unref?.();
			const target = connect();
			return new Promise<void>((resolve, reject) => {
				target?.addEventListener("open", () => resolve(), { once: true });
				target?.addEventListener("error", () => reject(new Error("Connection failed")), {
					once: true,
				});
			});
		},
		async stop() {
			stopped = true;
			clearTimeout(reconnectTimer);
			clearTimeout(idleTimer);
			clearInterval(sweepTimer);
			audit?.stop();
			resetDecisions();
			// Undelivered tokens are not kept past the connector's life.
			for (const cache of [changes, readCache]) for (const id of cache.keys()) forget(cache, id);
			const current = socket;
			socket = undefined;
			current?.close(CLOSE_CODES.NORMAL);
			await Promise.allSettled(work);
		},
	};
}
