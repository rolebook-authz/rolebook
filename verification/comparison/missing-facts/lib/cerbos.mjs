/* global process */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { evaluationErrorsOf } from "./decision-log.mjs";
import { ROOT } from "./pins.mjs";

const { binaryPath } = createRequire(import.meta.url)("cerbos");

/** The two settings of the decision point that change its answers here. */
export const CONFIGURATIONS = {
	default: {},
	strict: { engine: { strictEvaluation: true } },
	schema: { schema: { enforcement: "reject" } },
};

/** Generous, so that a busy host does not fail, and bounded, so that nothing waits forever. */
const TIMEOUT = 30_000;

function withTimeout(promise, label, milliseconds = TIMEOUT) {
	let timer;
	const late = new Promise((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`${label} took longer than ${milliseconds} ms`)),
			milliseconds,
		);
	});
	return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function call(socketPath, method, path, body) {
	let sent;
	const answer = new Promise((resolve, reject) => {
		sent = request({ socketPath, method, path }, (response) => {
			const chunks = [];
			response.on("data", (chunk) => chunks.push(chunk));
			response.on("error", reject);
			response.on("end", () =>
				resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }),
			);
		});
		sent.on("error", reject);
		sent.end(body === undefined ? undefined : JSON.stringify(body));
	});
	return withTimeout(answer, `${method} ${path}`).finally(() => sent.destroy());
}

/** Ends when the server answers or has stopped. */
async function untilServing(socketPath, server) {
	while (server.exitCode === null && server.signalCode === null) {
		const answer = await call(socketPath, "GET", "/_cerbos/health").catch(() => undefined);
		if (answer?.status === 200) return;
		await sleep(50);
	}
}

/**
 * Runs `use` against a server of its own. It listens on Unix sockets in a private directory, so it
 * takes no port, and sends no telemetry. Resolves to the decision log, which holds the evaluation errors.
 */
async function withServer(configuration, use) {
	const directory = mkdtempSync(join(tmpdir(), "rb-cerbos-"));
	const socketPath = join(directory, "http.sock");
	const decisionLog = join(directory, "decisions.jsonl");
	// JSON is valid YAML.
	const config = {
		server: { httpListenAddr: `unix:${socketPath}`, grpcListenAddr: `unix:${directory}/grpc.sock` },
		telemetry: { disabled: true },
		storage: { driver: "disk", disk: { directory: `${ROOT}fixtures/cerbos` } },
		audit: {
			enabled: true,
			accessLogsEnabled: false,
			decisionLogsEnabled: true,
			backend: "file",
			file: { path: decisionLog },
		},
		...CONFIGURATIONS[configuration],
	};
	writeFileSync(join(directory, "config.yaml"), JSON.stringify(config));
	let log = "";
	// An empty environment, so no variable of the caller changes the configuration.
	const args = ["server", "--log-level=error", `--config=${join(directory, "config.yaml")}`];
	const server = spawn(binaryPath, args, { env: {}, stdio: ["ignore", "pipe", "pipe"] });
	for (const stream of [server.stdout, server.stderr])
		stream.on("data", (chunk) => {
			log += chunk;
		});
	const exited = new Promise((resolve, reject) => {
		server.once("error", reject);
		server.once("exit", (code, signal) => resolve(signal ?? code));
	});
	const stoppedEarly = exited.then((status) => {
		throw new Error(`the server stopped by itself with ${status}`);
	});
	const kill = () => server.kill("SIGKILL");
	process.once("exit", kill);
	try {
		await Promise.race([stoppedEarly, withTimeout(untilServing(socketPath, server), "starting")]);
		await Promise.race([stoppedEarly, use(socketPath)]);
		// The decision log is complete once the server has stopped.
		server.kill("SIGTERM");
		const status = await withTimeout(exited, "stopping");
		if (status !== 0) throw new Error(`the server stopped with ${status}`);
		return readFileSync(decisionLog, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	} catch (error) {
		throw new Error(`Cerbos (${configuration}) failed: ${error.message}\n${log}`, { cause: error });
	} finally {
		kill();
		process.off("exit", kill);
		rmSync(directory, { recursive: true, force: true });
	}
}

const DECISIONS = { EFFECT_ALLOW: "allow", EFFECT_DENY: "deny" };

/** Every policy on one server configuration. The policies are two versions of one resource policy. */
export async function cerbosVariants(configuration, policies, { subject, cases }) {
	const answers = Object.fromEntries(policies.map((policy) => [policy, {}]));
	const decided = new Set();
	const log = await withServer(configuration, async (socketPath) => {
		for (const policy of policies)
			for (const [id, attr] of Object.entries(cases)) {
				const requestId = `${policy}/${id}`;
				const { status, text } = await call(socketPath, "POST", "/api/check/resources", {
					requestId,
					includeMeta: true,
					principal: {
						id: subject.id,
						roles: ["approver"],
						attr: { approvalLimit: subject.approvalLimit },
					},
					resources: [
						{
							actions: ["approve"],
							resource: { kind: "invoice", id: "invoice-1", policyVersion: policy, attr },
						},
					],
				});
				if (status !== 200) {
					answers[policy][id] = { decision: null, reported: null, errors: [`HTTP ${status}`] };
					continue;
				}
				decided.add(requestId);
				const [result] = JSON.parse(text).results;
				const decision = DECISIONS[result.actions.approve];
				if (!decision) throw new Error(`unexpected effect ${result.actions.approve}`);
				answers[policy][id] = {
					decision,
					reported: result.meta.actions.approve.matchedPolicy,
					errors: (result.validationErrors ?? []).map(
						({ path, message, source }) => `${source} ${path}: ${message}`,
					),
				};
			}
	});
	// The response does not mention evaluation errors. The decision log does.
	for (const [requestId, errors] of evaluationErrorsOf(log, decided)) {
		const [policy, id] = requestId.split("/");
		answers[policy][id].errors.push(...errors);
	}
	return answers;
}
