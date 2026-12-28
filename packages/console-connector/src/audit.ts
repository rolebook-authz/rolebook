import { type Frame, MAX_AUDIT_BATCH, OutboxEvent } from "@rolebook/console-protocol";
import {
	createOutboxDeliveryWorker,
	type OutboxDeliveryDecision,
	type OutboxDeliveryEvent,
	type OutboxDeliveryWorker,
} from "@rolebook/sharing";
import { bounded } from "./bound.js";
import { ignore } from "./events.js";
import type { ConsoleAuditOptions } from "./options.js";

/** Fixed reason recorded for an outbox event the host mapped to no console audit event. */
export const UNMAPPED_AUDIT_REASON = "Not a console audit event";
/** Fixed reason recorded for an event that names a tenant the console may not see. */
export const DISABLED_TENANT_AUDIT_REASON = "Tenant not enabled for the console";
/** Fixed reason recorded for an event whose mapping is malformed or carries another event's ID. */
export const INVALID_AUDIT_REASON = "Invalid console audit event";

export type AuditNackReason = Extract<Frame, { type: "audit.nack" }>["reason"];

/** The first backoff base; it doubles on each consecutive claim pass with at least one nack. */
const RETRY_BASE_MS = 1_000;
/** The largest backoff, which is also the longest delay the outbox accepts. */
const RETRY_MAX_MS = 300_000;
/** Sending resumes this long after the delay, once the outbox offers the rows again. */
const RETRY_MARGIN_MS = 50;

/** Equal jitter: half the base plus up to the other half, never 0. `nacks` counts from 1. */
function retryDelay(nacks: number, random: () => number) {
	const half = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (nacks - 1)) / 2;
	// A host source that throws or returns anything outside [0, 1] gets the step's longest delay.
	let jitter = 1;
	try {
		const value: unknown = random();
		if (typeof value === "number" && value >= 0 && value <= 1) jitter = value;
	} catch {
		// The refusal is still handled in full: only the jitter is lost.
	}
	return Math.round(half + half * jitter);
}

interface Waiter {
	readonly event: OutboxEvent;
	readonly resolve: (decision: OutboxDeliveryDecision) => void;
	readonly signal: AbortSignal;
	/** Its position in the claimed batch. */
	readonly order: number;
}

/** The tenants an event names, both sides of a move included, as one key. */
function tenantKey(waiter: Waiter) {
	const { tenantId, fromTenantId, toTenantId } = waiter.event;
	return JSON.stringify([...new Set([tenantId, fromTenantId, toTenantId].filter(Boolean))].sort());
}

interface Collecting {
	readonly waiters: Waiter[];
	/** When the claim that produced this batch began. */
	readonly claimedAt: number;
	/** The connection's sender when collection began; a batch is sent only through it. */
	readonly sender: ((batchId: string, events: OutboxEvent[]) => boolean) | undefined;
	/** Members that joined so far, in claim order. */
	joined: number;
	/** Members still running their mapping and tenant checks. */
	preparing: number;
	/** Set once every sink of the claimed batch has started. */
	ready: boolean;
}

/**
 * Copies committed outbox events to the console through the shared run-once delivery worker.
 * One `audit.batch` is in flight at a time; only the console's `audit.ack` acknowledges the
 * outbox rows. A nack returns them to the outbox and backs the whole stream off; a disconnect or
 * timeout leaves them for lease expiry.
 * Delivery is at least once and the console deduplicates on the event ID.
 */
export class AuditStream {
	private readonly worker: OutboxDeliveryWorker;
	private collecting: Collecting | undefined;
	/** Resolves when the batch in flight is acknowledged, rejected or abandoned. */
	private settled: (() => void) | undefined;
	private progressed = false;
	private inFlight: { readonly batchId: string; readonly waiters: readonly Waiter[] } | undefined;
	private running = false;
	private timer: ReturnType<typeof setInterval> | undefined;
	private sender: ((batchId: string, events: OutboxEvent[]) => boolean) | undefined;
	/**
	 * Backoff steps taken: one per pass with a nack, however many of its batches were nacked. Only a
	 * pass with an acknowledgement and no nack starts over.
	 */
	private nacks = 0;
	/** Whether the console nacked a batch of the current pass. */
	private passNacked = false;
	/** No pass starts before this `performance.now()` time. It outlives an ack and a pause. */
	private retryAt: number | undefined;
	private retryTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly options: ConsoleAuditOptions,
		settings: { readonly batchSize: number; readonly leaseMs: number; readonly pollMs: number },
		private readonly onBatch: (
			sent: number,
			acknowledged: boolean,
			reason?: AuditNackReason,
		) => void,
		private readonly isTenantEnabled: (tenantId: string) => boolean | Promise<boolean>,
		private readonly environmentId: string,
		/** Jitter source for the backoff after a nack, values in [0, 1]. */
		private readonly random: () => number = Math.random,
	) {
		this.pollMs = settings.pollMs;
		this.leaseMs = settings.leaseMs;
		const port = options.outbox;
		this.worker = createOutboxDeliveryWorker({
			// The lease is measured from before the claim, so database latency counts against it.
			outbox: {
				// Every outbox call is waited for at most the lease; one given up on leaves its rows
				// to lease expiry, as a disconnect does.
				claim: (input) => {
					this.claimedAt = Date.now();
					return bounded(() => port.claim(input), settings.leaseMs);
				},
				acknowledge: (token) => bounded(() => port.acknowledge(token), settings.leaseMs),
				retry: async (token, input) => {
					const accepted = await bounded(() => port.retry(token, input), settings.leaseMs);
					// The outbox counts the delay from its own write, which is later than the nack.
					this.holdFor(input.delayMs);
					return accepted;
				},
				quarantine: (token, input) =>
					bounded(() => port.quarantine(token, input), settings.leaseMs),
			},
			batchSize: Math.min(settings.batchSize, MAX_AUDIT_BATCH),
			leaseMs: settings.leaseMs,
			deliveryTimeoutMs: settings.leaseMs,
			deliver: (event, { signal }) => this.deliver(event, signal),
		});
	}
	private readonly pollMs: number;
	private readonly leaseMs: number;
	private claimedAt = 0;

	/** Start delivering through `send` while this instance is the primary connection. */
	resume(send: (batchId: string, events: OutboxEvent[]) => boolean) {
		this.sender = send;
		if (!this.timer) {
			this.timer = setInterval(() => this.tick(), this.pollMs);
			(this.timer as { unref?: () => void }).unref?.();
		}
		this.tick();
		this.schedule();
	}

	/**
	 * Stop sending; anything in flight is left unresolved and replays after lease expiry. A backoff
	 * still running is kept: `resume` waits for the rest of it.
	 */
	pause() {
		this.sender = undefined;
		clearInterval(this.timer);
		this.timer = undefined;
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.release({ status: "unresolved" });
	}

	/**
	 * The console stored the batch. A wait that another batch of this pass began still runs to its
	 * end; the pass decides when it ends whether the backoff starts over.
	 */
	acknowledge(batchId: string) {
		if (this.inFlight?.batchId !== batchId) return;
		const sent = this.inFlight.waiters.length;
		this.release({ status: "delivered" });
		this.onBatch(sent, true);
		// The pass is still running: it claims again when it ends.
		this.progressed = true;
	}

	/**
	 * The console refused the batch. Whatever the reason, its events stay pending and are offered
	 * again after the backoff; `not_primary` also stops sending until the next `resume`.
	 */
	reject(batchId: string, reason: AuditNackReason) {
		if (this.inFlight?.batchId !== batchId) return;
		const sent = this.inFlight.waiters.length;
		if (!this.passNacked) this.nacks++;
		this.passNacked = true;
		const delayMs = retryDelay(this.nacks, this.random);
		this.holdFor(delayMs);
		this.release({ status: "retry", delayMs });
		if (reason === "not_primary") this.pause();
		this.onBatch(sent, false, reason);
	}

	/** Start no pass for `delayMs` and the margin from now, nor before an earlier hold ends. */
	private holdFor(delayMs: number) {
		this.retryAt = Math.max(this.retryAt ?? 0, performance.now() + delayMs + RETRY_MARGIN_MS);
	}

	private endBackoff() {
		this.retryAt = undefined;
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
	}

	/** Arm the timer that resumes sending once the backoff ends. */
	private schedule() {
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		// A running pass arms it when it ends, a paused stream when it resumes.
		if (this.running || !this.sender || this.retryAt === undefined) return;
		this.retryTimer = setTimeout(
			() => {
				this.endBackoff();
				this.tick();
			},
			Math.max(0, this.retryAt - performance.now()),
		);
		(this.retryTimer as { unref?: () => void }).unref?.();
	}

	/**
	 * A sink whose lease expired or was aborted. A collected event is removed before it can be sent;
	 * a batch already sent is abandoned whole, and a late ack for it is ignored.
	 */
	private abandon(waiter: Waiter, batch: Collecting) {
		if (this.inFlight?.waiters.includes(waiter)) {
			this.release({ status: "unresolved" });
			return;
		}
		const index = batch.waiters.indexOf(waiter);
		if (index >= 0) batch.waiters.splice(index, 1);
		waiter.resolve({ status: "unresolved" });
	}

	private release(decision: OutboxDeliveryDecision) {
		const batch = this.inFlight;
		this.inFlight = undefined;
		for (const waiter of batch?.waiters ?? []) waiter.resolve(decision);
		const settled = this.settled;
		this.settled = undefined;
		settled?.();
	}

	/** Release the batch in flight only if it is still `batchId`: a sender may have replaced it. */
	private releaseBatch(batchId: string, decision: OutboxDeliveryDecision) {
		if (this.inFlight?.batchId === batchId) this.release(decision);
	}

	private tick() {
		if (this.running || !this.sender) return;
		// The poll never cuts a backoff short.
		if (this.retryAt !== undefined && performance.now() < this.retryAt) return;
		this.endBackoff();
		this.passNacked = false;
		this.running = true;
		void this.worker
			.runOnce()
			.catch(ignore)
			.finally(() => {
				this.running = false;
				// A pass that delivered something may have left more behind: claim again at once, or
				// after the backoff if the console also nacked a batch. Decided here, not at the ack,
				// so that the order of the two does not matter.
				if (this.progressed) {
					this.progressed = false;
					if (!this.passNacked) this.nacks = 0;
					this.tick();
				}
				this.schedule();
			});
	}

	/**
	 * Join the batch being collected. Every sink of one claimed batch joins before the collection
	 * timer fires; the batch is sent once that timer has fired and every member finished its checks.
	 */
	private join(): Collecting {
		if (!this.collecting) {
			const batch: Collecting = {
				waiters: [],
				sender: this.sender,
				claimedAt: this.claimedAt,
				joined: 0,
				preparing: 0,
				ready: false,
			};
			this.collecting = batch;
			setTimeout(() => {
				batch.ready = true;
				this.settle(batch);
			}, 0);
		}
		this.collecting.preparing++;
		return this.collecting;
	}

	private settle(batch: Collecting) {
		if (!batch.ready || batch.preparing > 0) return;
		if (this.collecting === batch) this.collecting = undefined;
		this.flush(batch);
	}

	private async deliver(
		event: OutboxDeliveryEvent,
		signal: AbortSignal,
	): Promise<OutboxDeliveryDecision> {
		const batch = this.join();
		const order = batch.joined++;
		let decision: OutboxDeliveryDecision | OutboxEvent;
		try {
			decision = await this.check(event, signal);
		} catch {
			decision = { status: "unresolved" };
		}
		if (!("id" in decision)) {
			batch.preparing--;
			this.settle(batch);
			return decision;
		}
		const mapped = decision;
		return new Promise<OutboxDeliveryDecision>((resolve) => {
			const waiter: Waiter = { event: mapped, resolve, signal, order };
			signal.addEventListener("abort", () => this.abandon(waiter, batch), { once: true });
			batch.waiters.push(waiter);
			batch.preparing--;
			this.settle(batch);
		});
	}

	/** The mapped event, or the decision for an event that is not sent. */
	private async check(
		event: OutboxDeliveryEvent,
		signal: AbortSignal,
	): Promise<OutboxDeliveryDecision | OutboxEvent> {
		// An outbox wired to another environment is never read here: its events stay pending,
		// neither sent nor quarantined.
		if (event.environmentId !== this.environmentId) return { status: "unresolved" };
		let parsed: ReturnType<typeof OutboxEvent.safeParse>;
		try {
			const candidate = this.options.toEvent(event);
			if (candidate === undefined) return { status: "quarantine", reason: UNMAPPED_AUDIT_REASON };
			parsed = OutboxEvent.safeParse(candidate);
		} catch {
			// The host's mapping threw: that may pass, so the event is retried.
			return { status: "unresolved" };
		}
		// Mapping the same event again gives the same answer: retrying it would only hold others up.
		if (!parsed.success || parsed.data.id !== event.eventId)
			return { status: "quarantine", reason: INVALID_AUDIT_REASON };
		const mapped = parsed.data;
		const refused = await this.approve(mapped);
		if (refused) return refused;
		if (signal.aborted) return { status: "unresolved" };
		return mapped;
	}

	/**
	 * Every tenant the event names, both sides of a move included, must be one the console may see.
	 * Returns the decision for an event that is not sent, or undefined when it may be.
	 */
	private async approve(event: OutboxEvent): Promise<OutboxDeliveryDecision | undefined> {
		const tenants = new Set(
			[event.tenantId, event.fromTenantId, event.toTenantId].filter(
				(id): id is string => id !== undefined,
			),
		);
		// Both sides of a move are asked together, as one check.
		let answers: unknown[];
		try {
			answers = await Promise.all([...tenants].map((tenantId) => this.isTenantEnabled(tenantId)));
		} catch {
			return { status: "unresolved" };
		}
		if (answers.some((enabled) => enabled !== true))
			return { status: "quarantine", reason: DISABLED_TENANT_AUDIT_REASON };
		return undefined;
	}

	/** Whether the batch's lease still leaves a margin to send in. */
	private leased(batch: Collecting) {
		return Date.now() < batch.claimedAt + this.leaseMs - Math.min(1_000, this.leaseMs / 4);
	}

	private flush(batch: Collecting) {
		void this.send(batch).catch(() => {
			for (const waiter of batch.waiters) waiter.resolve({ status: "unresolved" });
		});
	}

	private async send(batch: Collecting) {
		// Each batch sent carries the events of one tenant (or one move's pair). The tenant groups
		// of a claimed batch go one after another, in claim order, while the lease margin holds:
		// approve, send, wait for the console's answer, next.
		const groups = new Map<string, Waiter[]>();
		for (const waiter of [...batch.waiters].sort((a, b) => a.order - b.order)) {
			const key = tenantKey(waiter);
			groups.set(key, [...(groups.get(key) ?? []), waiter]);
		}
		for (const group of groups.values()) {
			// A sink aborted while its batch was collected is never sent.
			let waiters = group.filter((waiter) => !waiter.signal.aborted);
			if (!waiters.length) continue;
			const event = (waiters[0] as Waiter).event;
			// Approval is taken right before sending. For a pair, both tenants are asked again after
			// the first answers, so an approval that went stale while the other was awaited is caught.
			let refused = await this.approve(event);
			if (!refused && tenantKey(waiters[0] as Waiter).includes(","))
				refused = await this.approve(event);
			if (refused) {
				for (const waiter of waiters) waiter.resolve(refused);
				continue;
			}
			waiters = waiters.filter((waiter) => !waiter.signal.aborted);
			const send = this.sender;
			// Nothing is sent once the lease is nearly spent, nor on a connection other than the one
			// the batch was collected for.
			if (
				!waiters.length ||
				this.inFlight ||
				!send ||
				send !== batch.sender ||
				!this.leased(batch)
			) {
				for (const waiter of waiters) waiter.resolve({ status: "unresolved" });
				continue;
			}
			const batchId = `batch_${crypto.randomUUID().replaceAll("-", "")}`;
			const settled = new Promise<void>((resolve) => {
				this.settled = resolve;
			});
			this.inFlight = { batchId, waiters };
			try {
				const sent = send(
					batchId,
					waiters.map((waiter) => waiter.event),
				);
				if (!sent) this.releaseBatch(batchId, { status: "unresolved" });
			} catch (error) {
				// Whether it went out is unknown: the lease replays it, and a late ack is ignored.
				this.releaseBatch(batchId, { status: "unresolved" });
				throw error;
			}
			await settled;
		}
	}

	stop() {
		this.pause();
	}
}
