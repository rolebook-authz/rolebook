/**
 * Run with Node. Counts `unhandledRejection` events (this handler exists only in this child
 * process) to show that a floating failed `runOnce` stays exactly one unhandled rejection with and
 * without a diagnostics observer, and that an awaited one is handled with its identical exception.
 * Preload `./node-resolve-rolebook.ts` so `@rolebook/core` resolves to the workspace build.
 */
import {
	createOutboxDeliveryWorker,
	type OutboxDeliveryDiagnosticsOptions,
	type OutboxDeliveryPort,
} from "../dist/index.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
	unhandled.push(reason);
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const failingPort: OutboxDeliveryPort = {
	claim: async () => {
		throw new Error("storage detail");
	},
	acknowledge: async () => true,
	retry: async () => true,
	quarantine: async () => undefined,
};
const make = (diagnostics?: OutboxDeliveryDiagnosticsOptions) =>
	createOutboxDeliveryWorker({
		outbox: failingPort,
		deliver: async () => ({ status: "delivered" }),
		batchSize: 1,
		leaseMs: 1000,
		deliveryTimeoutMs: 1000,
		...(diagnostics ? { diagnostics } : {}),
	});
const modes = {
	absent: undefined,
	observer: { observe: () => {} },
} satisfies Record<string, OutboxDeliveryDiagnosticsOptions | undefined>;
const report: Record<string, unknown> = {};
for (const [mode, diagnostics] of Object.entries(modes)) {
	// Floating: never awaited or caught.
	unhandled.length = 0;
	void make(diagnostics).runOnce();
	await settle();
	const floating = unhandled.length;
	const floatingIsClaimError =
		unhandled[0] instanceof Error && unhandled[0].message.startsWith("Outbox claim failed");
	// Awaited: handled, and the caller sees the identical thrown value.
	unhandled.length = 0;
	const sentinel = new Error("input sentinel");
	let caught: unknown;
	try {
		await make(diagnostics).runOnce({
			get signal(): AbortSignal {
				throw sentinel;
			},
		});
	} catch (error) {
		caught = error;
	}
	await settle();
	report[mode] = {
		floating,
		floatingIsClaimError,
		awaitedUnhandled: unhandled.length,
		identical: caught === sentinel,
	};
}
console.log(JSON.stringify(report));
