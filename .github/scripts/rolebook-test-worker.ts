import { runWorkerProcess } from "../../packages/sharing-testkit/runner/worker.ts";

export * from "../../packages/sharing-testkit/runner/protocol.ts";
export * from "../../packages/sharing-testkit/runner/worker.ts";

if (import.meta.main) {
	runWorkerProcess(process);
}
