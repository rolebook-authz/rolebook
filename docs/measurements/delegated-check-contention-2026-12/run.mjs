import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir, loadavg, cpus, totalmem, release, arch } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { connection } from "./fixture.mjs";

const backend = process.argv[2];
if (
	!["postgres", "sqlite"].includes(backend) ||
	(backend === "postgres" && !process.env.ROLEBOOK_POSTGRES_TEST_URL)
)
	throw new Error("Specify sqlite or postgres (requires ROLEBOOK_POSTGRES_TEST_URL)");
const directory = mkdtempSync(join(tmpdir(), "grant-bench-"));
const config = {
	backend,
	path: join(directory, "wal.db"),
	schema: `bench_${crypto.randomUUID().replaceAll("-", "")}`,
};
const admin = connection(config);
const report = {
	backend,
	cpu: cpus()[0].model,
	logical: cpus().length,
	ram: totalmem(),
	os: release(),
	arch: arch(),
	bun: Bun.version,
	loadStart: loadavg(),
	runs: [],
};
const call = async (worker, kind, id) => {
	const response = once(worker, "message");
	worker.postMessage([kind, id]);
	const [value] = await response;
	if (value.error) throw new Error(value.error);
	return value;
};
const percentile = (values, p) =>
	values.toSorted((a, b) => a - b)[Math.ceil(values.length * p) - 1];
async function scenario(readers) {
	const workers = [];
	try {
		for (let i = 0; i <= readers; i++) {
			const worker = new Worker(new URL("./worker.mjs", import.meta.url), { workerData: config });
			workers.push(worker);
			await once(worker, "message");
		}
		const grants = [];
		for (let i = 0; i < 110; i++) grants.push((await admin.run("issue")).id);
		let sampling = false;
		const waits = [];
		const sample = async () => {
			while (sampling && backend === "postgres") {
				waits.push(await admin.sampleLocks());
				await Bun.sleep(2);
			}
		};
		const checks = [],
			writes = [];
		let started, sampler;
		try {
			for (const [i, id] of grants.entries()) {
				if (i === 10) {
					sampling = true;
					started = performance.now();
					sampler = sample();
				}
				const index = i - 10;
				const writer = index % 4 === 0 ? (index % 8 === 0 ? "revoke" : "narrow") : undefined;
				const work = workers.slice(0, readers).map((worker) => call(worker, "check", id));
				const write = writer && call(workers[readers], writer, id);
				const [readResults, writeResult] = await Promise.all([Promise.all(work), write]);
				if (readResults.some((r) => r.code !== "ALLOWED" && writer !== "revoke"))
					throw new Error("Unexpected refusal");
				if (i >= 10) {
					checks.push(...readResults);
					if (writeResult) writes.push(writeResult);
				}
			}
			const seconds = (performance.now() - started) / 1000;
			const stats = (rows) => ({
				count: rows.length,
				retries: rows.reduce((n, r) => n + r.retries, 0),
				retriedOperations: rows.filter((r) => r.retries > 0).length,
				latencyMs: [0.5, 0.95, 0.99].map((p) =>
					percentile(
						rows.map((r) => r.latency),
						p,
					),
				),
				admissionP95Ms: percentile(
					rows.map((r) => r.admission),
					0.95,
				),
			});
			report.runs.push({
				readers,
				seconds,
				checks: stats(checks),
				writers: stats(writes),
				checksPerSecond: checks.length / seconds,
				refused: checks.filter((r) => r.code === "REFUSED").length,
				lockSamples: waits.length,
				blockedSamples: waits.filter((ms) => ms > 0).length,
				maxObservedLockAgeMs: Math.max(0, ...waits),
			});
		} finally {
			sampling = false;
			await sampler;
		}
		// Once the writers commit, the last revoked grant must refuse and the last narrowed grant must allow.
		for (const [index, code] of [
			[106, "REFUSED"],
			[102, "ALLOWED"],
		]) {
			if ((await call(workers[0], "check", grants[index])).code !== code)
				throw new Error("Post-write check failed");
		}
		await Promise.all(workers.map((worker) => call(worker, "close")));
	} finally {
		await Promise.all(workers.map((worker) => worker.terminate()));
	}
}
try {
	report.version = await admin.init();
	for (const n of [1, 4, 12]) await scenario(n);
	report.loadEnd = loadavg();
	console.log(JSON.stringify(report, null, 2));
} finally {
	try {
		await admin.cleanup();
	} finally {
		await admin.close();
		rmSync(directory, { recursive: true, force: true });
	}
}
