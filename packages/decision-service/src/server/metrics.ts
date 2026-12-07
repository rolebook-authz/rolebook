import type { DecisionService } from "../types.js";

/** The route families the server reports. Nothing else about a request is observed. */
export type DecisionServerRoute =
	| "check"
	| "checkBatch"
	| "healthz"
	| "readyz"
	| "metrics"
	| "other";

/**
 * One finished request: route family, HTTP status (0 when the client left before any response)
 * and wall duration. It never carries credentials, headers, bodies, facts, ids or addresses.
 */
export interface DecisionServerEvent {
	readonly route: DecisionServerRoute;
	readonly status: number;
	readonly durationMs: number;
}

const ROUTES: readonly DecisionServerRoute[] = [
	"check",
	"checkBatch",
	"healthz",
	"readyz",
	"metrics",
	"other",
];
/** Histogram bucket upper bounds, seconds. */
const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";
const PREFIX = "rolebook_decision_server";

interface Histogram {
	readonly counts: number[];
	sum: number;
	count: number;
}

/** In-process request counters, rendered in the Prometheus text exposition format. */
export class ServerMetrics {
	readonly #requests = new Map<string, number>();
	readonly #durations = new Map<DecisionServerRoute, Histogram>();
	#listenerErrors = 0;

	constructor() {
		for (const route of ROUTES)
			this.#durations.set(route, { counts: BUCKETS.map(() => 0), sum: 0, count: 0 });
	}

	record(event: DecisionServerEvent): void {
		const key = `${event.route} ${event.status}`;
		this.#requests.set(key, (this.#requests.get(key) ?? 0) + 1);
		const histogram = this.#durations.get(event.route) as Histogram;
		const seconds = event.durationMs / 1000;
		BUCKETS.forEach((bound, index) => {
			if (seconds <= bound) histogram.counts[index] = (histogram.counts[index] as number) + 1;
		});
		histogram.sum += seconds;
		histogram.count++;
	}

	/** A socket or accept error on the listener after it started listening. */
	listenerError(): void {
		this.#listenerErrors++;
	}

	render(inFlight: number, telemetry: DecisionService["decisionTelemetryMetrics"]): string {
		const lines = [
			`# HELP ${PREFIX}_requests_total Requests answered, by route family and HTTP status.`,
			`# TYPE ${PREFIX}_requests_total counter`,
		];
		for (const [key, count] of [...this.#requests].sort(([a], [b]) => (a < b ? -1 : 1))) {
			const [route, status] = key.split(" ");
			lines.push(`${PREFIX}_requests_total{route="${route}",status="${status}"} ${count}`);
		}
		lines.push(
			`# HELP ${PREFIX}_in_flight_requests Decision requests currently being served.`,
			`# TYPE ${PREFIX}_in_flight_requests gauge`,
			`${PREFIX}_in_flight_requests ${inFlight}`,
			`# HELP ${PREFIX}_listener_errors_total Listener socket or accept errors after listening.`,
			`# TYPE ${PREFIX}_listener_errors_total counter`,
			`${PREFIX}_listener_errors_total ${this.#listenerErrors}`,
			`# HELP ${PREFIX}_request_duration_seconds Request duration, by route family.`,
			`# TYPE ${PREFIX}_request_duration_seconds histogram`,
		);
		for (const [route, histogram] of this.#durations) {
			BUCKETS.forEach((bound, index) => {
				lines.push(
					`${PREFIX}_request_duration_seconds_bucket{route="${route}",le="${bound}"} ${histogram.counts[index]}`,
				);
			});
			lines.push(
				`${PREFIX}_request_duration_seconds_bucket{route="${route}",le="+Inf"} ${histogram.count}`,
				`${PREFIX}_request_duration_seconds_sum{route="${route}"} ${histogram.sum}`,
				`${PREFIX}_request_duration_seconds_count{route="${route}"} ${histogram.count}`,
			);
		}
		const service = "rolebook_decision_service";
		lines.push(
			`# HELP ${service}_pre_admission_refusals_total Requests refused before item admission.`,
			`# TYPE ${service}_pre_admission_refusals_total counter`,
			`${service}_pre_admission_refusals_total ${telemetry.preAdmissionRefusals}`,
			`# HELP ${service}_telemetry_buffer_dropped_total Decision telemetry events dropped.`,
			`# TYPE ${service}_telemetry_buffer_dropped_total counter`,
			`${service}_telemetry_buffer_dropped_total ${telemetry.bufferDropped}`,
			`# HELP ${service}_telemetry_sink_errors_total Decision telemetry sink failures.`,
			`# TYPE ${service}_telemetry_sink_errors_total counter`,
			`${service}_telemetry_sink_errors_total ${telemetry.sinkErrors}`,
		);
		return `${lines.join("\n")}\n`;
	}
}
