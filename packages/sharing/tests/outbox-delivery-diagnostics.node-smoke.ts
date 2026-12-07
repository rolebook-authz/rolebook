/**
 * Run with Node, not Bun: Node reports an exception thrown by an `abort` event listener as an
 * uncaught exception even when `controller.abort()` sits inside try/catch. This script installs no
 * uncaughtException handler, so any such crash exits non-zero. The observer would install a
 * throwing abort listener on any signal-like argument it is given; the contract gives it none.
 * Preload `./node-resolve-rolebook.ts` so `@rolebook/core` resolves to the workspace build.
 */
import { createOutboxDeliveryWorker, type OutboxDeliveryPort } from "../dist/index.js";

const port: OutboxDeliveryPort = {
	claim: async () => [],
	acknowledge: async () => true,
	retry: async () => true,
	quarantine: async () => undefined,
};
let release: (() => void) | undefined;
const argumentCounts: number[] = [];
const worker = createOutboxDeliveryWorker({
	outbox: port,
	deliver: async () => ({ status: "delivered" }),
	batchSize: 1,
	leaseMs: 1000,
	deliveryTimeoutMs: 1000,
	diagnostics: {
		queueLimit: 1,
		observerTimeoutMs: 1,
		observe(...args: unknown[]) {
			argumentCounts.push(args.length);
			for (const arg of args.slice(1)) {
				const signal = (arg as { signal?: AbortSignal } | undefined)?.signal;
				signal?.addEventListener("abort", () => {
					throw new Error("observer abort listener");
				});
			}
			if (argumentCounts.length === 1)
				return new Promise<void>((resolve) => {
					release = resolve;
				});
			return undefined;
		},
	},
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
async function until(condition: () => boolean) {
	for (let turn = 0; turn < 5000; turn++) {
		if (condition()) return;
		await tick();
	}
	throw new Error("condition not reached");
}
await worker.runOnce();
await until(() => worker.diagnostics().observation.timedOut === 1);
await worker.runOnce();
for (let i = 0; i < 20; i++) await tick();
const { status, outstanding, timedOut, queued } = worker.diagnostics().observation;
const stalled = { status, outstanding, timedOut, queued };
release?.();
await until(() => worker.diagnostics().observation.completed === 1);
const after = worker.diagnostics().observation;
const recovered = {
	status: after.status,
	outstanding: after.outstanding,
	timedOut: after.timedOut,
	completed: after.completed,
};
console.log(JSON.stringify({ argumentCounts, stalled, recovered }));
