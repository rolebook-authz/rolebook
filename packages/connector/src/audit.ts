import { MAX_AUDIT_BATCH, OutboxEvent } from "@rolebook/connector-protocol";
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
 * outbox rows. A nack retries them; a disconnect or timeout leaves them for lease expiry.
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

	constructor(
		private readonly options: ConsoleAuditOptions,
		settings: { readonly batchSize: number; readonly leaseMs: number; readonly pollMs: number },
		private readonly onBatch: (sent: number, acknowledged: boolean) => void,
		private readonly isTenantEnabled: (tenantId: string) => boolean | Promise<boolean>,
		private readonly environmentId: string,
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
				retry: (token, input) => bounded(() => port.retry(token, input), settings.leaseMs),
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
		if (!this.timer) this.timer = setInterval(() => this.tick(), this.pollMs);
		this.tick();
	}

	/** Stop sending; anything in flight is left unresolved and replays after lease expiry. */
	pause() {
		this.sender = undefined;
		clearInterval(this.timer);
		this.timer = undefined;
		this.release({ status: "unresolved" });
	}

	acknowledge(batchId: string) {
		if (this.inFlight?.batchId !== batchId) return;
		const sent = this.inFlight.waiters.length;
		this.release({ status: "delivered" });
		this.onBatch(sent, true);
		this.progressed = true;
		this.tick();
	}

	reject(batchId: string) {
		if (this.inFlight?.batchId !== batchId) return;
		const sent = this.inFlight.waiters.length;
		this.release({ status: "retry", delayMs: 0 });
		this.onBatch(sent, false);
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

	private tick() {
		if (this.running || !this.sender) return;
		this.running = true;
		void this.worker
			.runOnce()
			.catch(ignore)
			.finally(() => {
				this.running = false;
				// A pass that delivered something may have left more behind: claim again at once.
				if (this.progressed) {
					this.progressed = false;
					this.tick();
				}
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
		let mapped: OutboxEvent | undefined;
		try {
			const candidate = this.options.toEvent(event);
			mapped = candidate === undefined ? undefined : OutboxEvent.parse(candidate);
		} catch {
			return { status: "unresolved" };
		}
		if (!mapped) return { status: "quarantine", reason: UNMAPPED_AUDIT_REASON };
		if (mapped.id !== event.eventId) return { status: "unresolved" };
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
			if (
				!send(
					batchId,
					waiters.map((waiter) => waiter.event),
				)
			)
				this.release({ status: "unresolved" });
			await settled;
		}
	}

	stop() {
		this.pause();
	}
}
