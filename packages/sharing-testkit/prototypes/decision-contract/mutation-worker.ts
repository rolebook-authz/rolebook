/**
 * ROLEBOOK-72 mutation worker, run only as a child process by mutation-harness.ts:
 *
 *   bun --no-env-file mutation-worker.ts <copy-directory> <fixture-directory> <vector-id>...
 *
 * It imports Core from <copy-directory>/src/index.ts and the decoder from
 * <copy-directory>/decoder.ts, evaluates each named vector with every feature enabled, and prints
 * one JSON line. A thrown ContractHarnessError (internal-error notification, non-policy throw,
 * malformed decision) or any other failure is reported as a fault, never as a disagreement.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContractDecodeResult } from "./decoder.js";
import { CONTRACT_FEATURES, type DecisionCoreApi } from "./evaluate.js";
import { type CorpusManifest, runVector } from "./manifest.js";

const [directory = "", fixtureDirectory = "", ...ids] = process.argv.slice(2);
try {
	const core = (await import(join(directory, "src", "index.ts"))) as DecisionCoreApi;
	const decoder = (await import(join(directory, "decoder.ts"))) as {
		readonly decodeContractBytes: (bytes: Uint8Array) => ContractDecodeResult;
	};
	const manifestText = readFileSync(join(fixtureDirectory, "manifest.json"), "utf8");
	const manifest = JSON.parse(manifestText) as CorpusManifest;
	const features = new Set(CONTRACT_FEATURES);
	const vectors = new Map(manifest.vectors.map((entry) => [entry.id, entry]));
	const results = ids.map((id) => {
		const vector = vectors.get(id);
		if (vector === undefined) return { id, verdict: "fault", detail: "unknown vector" };
		try {
			const bytes = readFileSync(join(fixtureDirectory, `${id}.wire`));
			const verdict = runVector(core, vector, bytes, features, decoder.decodeContractBytes);
			if (verdict.status === "agree") return { id, verdict: "agree", detail: "" };
			if (verdict.status === "disagree")
				return { id, verdict: "disagree", detail: verdict.mismatches.join("; ") };
			return { id, verdict: "fault", detail: `unsupported ${verdict.feature}` };
		} catch (error) {
			return {
				id,
				verdict: "fault",
				detail: error instanceof Error ? error.message : String(error),
			};
		}
	});
	process.stdout.write(`${JSON.stringify({ ok: true, results })}\n`);
} catch (error) {
	process.stdout.write(`${JSON.stringify({ ok: false, error: String(error) })}\n`);
	process.exitCode = 3;
}
