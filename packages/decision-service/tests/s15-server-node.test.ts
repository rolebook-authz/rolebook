// The listener under Node.js, which the container image runs. Bun's HTTP server handles one
// request of a connection at a time, so only Node shows what pipelined requests and unread answers
// do. Uses the pinned Node.js floor installed via .github/scripts/runtime-check-cli.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
let directory: string | undefined;
let nodeBin: string;

beforeAll(async () => {
	nodeBin = execFileSync(
		process.execPath,
		[local("../../../.github/scripts/runtime-check-cli.ts"), "install", "floor"],
		{ encoding: "utf8" },
	).trim();
	directory = mkdtempSync(join(tmpdir(), "rolebook-listener-"));
	const built = await Bun.build({
		entrypoints: [local("./fixtures/node/listener.ts")],
		outdir: directory,
		naming: "listener.mjs",
		target: "node",
		format: "esm",
	});
	expect(built.success).toBe(true);
	// The first run downloads the pinned Node.js, which takes longer than the default 5 seconds.
}, 180_000);
afterAll(() => {
	if (directory !== undefined) rmSync(directory, { recursive: true, force: true });
});

async function scenario(name: string): Promise<unknown> {
	const child = spawn(nodeBin, [join(directory as string, "listener.mjs"), name], {
		env: { ...process.env, ROLEBOOK_TEST_TLS_DIR: local("./fixtures/tls") },
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 20_000,
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const code = await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	if (code !== 0) throw new Error(`${name} exited with ${String(code)}: ${stderr}`);
	const { node, result } = JSON.parse(stdout) as { node: string; result: unknown };
	expect(Number(node.split(".")[0])).toBeGreaterThanOrEqual(24);
	return result;
}

describe("S15 server on Node.js", () => {
	test("one connection that pipelines and never reads cannot take every slot", async () => {
		const { inFlight, other } = (await scenario("pipelinedFlood")) as {
			inFlight: number;
			other: number;
		};
		expect(inFlight).toBeLessThanOrEqual(8);
		expect(other).toBe(200);
	}, 30_000);

	test("answers nobody reads free their slots at the request deadline", async () => {
		expect(await scenario("unreadAnswers")).toEqual({
			during: { inFlight: 4, other: 503 },
			after: { inFlight: 0, other: 200 },
		});
	}, 30_000);

	test("a client that disconnects with pipelined requests open frees all their slots", async () => {
		expect(await scenario("pipelinedDisconnect")).toEqual({ during: 8, after: 0 });
	}, 30_000);

	test("a request queued behind the refusal that closes its connection frees its slot", async () => {
		expect(await scenario("requestAfterRefusal")).toEqual({
			statuses: [200, 200, 200, 200, 200, 200, 200, 200, 503],
			inFlight: 0,
			closedPromptly: true,
		});
	}, 30_000);

	test("an answer waiting behind a slower one does not use up its reading time", async () => {
		expect(await scenario("queuedAnswers")).toEqual({
			firstDelivered: true,
			secondWaiting: 1,
			secondExpired: 0,
		});
	}, 30_000);

	test("a queued timeout drains late data and end without an uncaught stream error", async () => {
		expect(await scenario("cancelledBody")).toEqual([200, 504, 200]);
	}, 30_000);

	test("a client that reads keeps its connection, and may pipeline a few requests", async () => {
		expect(await scenario("keepAlive")).toEqual({ statuses: [200, 200, 200, 200, 200, 200] });
	}, 30_000);

	test("TLS files from the environment keep the module's client certificate requirement", async () => {
		expect(await scenario("environmentTls")).toEqual({ without: "refused", withCertificate: 200 });
	}, 30_000);

	test("repeated fields named like inherited properties are ordinary fields", async () => {
		expect(await scenario("inheritedNames")).toEqual({
			"two constructor": [200, "decision"],
			"two __proto__": [200, "decision"],
			"two toString": [200, "decision"],
			"two x-other": [200, "decision"],
		});
	}, 30_000);

	test("a key server slower than the authentication deadline is downloaded once", async () => {
		expect(await scenario("slowKeyServer")).toEqual({
			requests: 1,
			first: "no keys yet",
			last: "svc-alice",
		});
	}, 30_000);
});
