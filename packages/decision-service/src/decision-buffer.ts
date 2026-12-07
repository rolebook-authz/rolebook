import { createDecisionEvent, type DecisionEvent, type DecisionEventSink } from "@rolebook/core";
import { closedRecord, ConfigurationError } from "./registry.js";
export interface ServiceDecisionTelemetry {
	readonly sink: DecisionEventSink;
	readonly bufferSize?: number;
	readonly maxInFlightSinks?: number;
	readonly timeoutMs?: number;
}
function bounded(value: unknown, fallback: number, min: number, max: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
		throw new ConfigurationError("Invalid decision telemetry bound");
	return value;
}
/** An expired callback holds its permit until it settles, including when it ignores abort. */
export class DecisionBuffer {
	readonly #events: (DecisionEvent | undefined)[];
	readonly #append: DecisionEventSink["append"];
	readonly #concurrency: number;
	readonly #timeout: number;
	#read = 0;
	#size = 0;
	#active = 0;
	#scheduled: ReturnType<typeof setTimeout> | undefined;
	#closed = false;
	readonly #deliveries = new Map<AbortController, ReturnType<typeof setTimeout>>();
	bufferDropped = 0;
	sinkErrors = 0;
	constructor(config: unknown) {
		const opts = closedRecord(
			config,
			"decisionTelemetry",
			["sink"],
			["bufferSize", "maxInFlightSinks", "timeoutMs"],
		);
		const sink = opts.sink as DecisionEventSink;
		if (typeof sink?.append !== "function") throw new ConfigurationError("Invalid decision sink");
		this.#append = sink.append.bind(sink);
		this.#events = new Array(bounded(opts.bufferSize, 4096, 64, 65536));
		this.#concurrency = bounded(opts.maxInFlightSinks, 4, 1, 32);
		this.#timeout = bounded(opts.timeoutMs, 5000, 1, 30000);
	}
	close() {
		this.#closed = true;
		clearTimeout(this.#scheduled);
		this.bufferDropped += this.#size;
		this.#events.fill(undefined);
		this.#size = 0;
		for (const [controller, timer] of this.#deliveries) {
			clearTimeout(timer);
			controller.abort();
		}
		this.#deliveries.clear();
	}
	enqueue(data: Parameters<typeof createDecisionEvent>[0]) {
		if (this.#closed || this.#size === this.#events.length) {
			this.bufferDropped++;
			return;
		}
		try {
			this.#events[(this.#read + this.#size) % this.#events.length] = createDecisionEvent(data);
			this.#size++;
			this.#schedule();
		} catch {
			this.sinkErrors++;
		}
	}
	#schedule() {
		if (this.#scheduled || !this.#size || this.#active >= this.#concurrency) return;
		this.#scheduled = setTimeout(() => {
			this.#scheduled = undefined;
			while (this.#size && this.#active < this.#concurrency) {
				const event = this.#events[this.#read] as DecisionEvent;
				this.#events[this.#read] = undefined;
				this.#read = (this.#read + 1) % this.#events.length;
				this.#size--;
				this.#active++;
				void this.#deliver(event);
			}
		}, 0);
		this.#scheduled.unref?.();
	}
	async #deliver(event: DecisionEvent) {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			this.sinkErrors++;
			controller.abort();
		}, this.#timeout);
		timer.unref?.();
		this.#deliveries.set(controller, timer);
		try {
			await this.#append(event, { signal: controller.signal });
		} catch {
			if (!controller.signal.aborted) this.sinkErrors++;
		} finally {
			clearTimeout(timer);
			this.#deliveries.delete(controller);
			this.#active--;
			this.#schedule();
		}
	}
}
