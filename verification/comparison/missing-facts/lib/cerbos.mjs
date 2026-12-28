/* global process */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ROOT } from "./pins.mjs";

const { binaryPath } = createRequire(import.meta.url)("cerbos");

/** The two settings of the decision point that change its answers here. */
export const CONFIGURATIONS = {
	default: {},
	strict: { engine: { strictEvaluation: true } },
	schema: { schema: { enforcement: "reject" } },
};

function call(socketPath, method, path, body) {
	return new Promise((resolve, reject) => {
		const sent = request({ socketPath, method, path }, (response) => {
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
}

async function untilServing(socketPath, server) {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		if (server.exitCode !== null) throw new Error(`Cerbos stopped with ${server.exitCode}`);
		const answer = await call(socketPath, "GET", "/_cerbos/health").catch(() => undefined);
		if (answer?.status === 200) return;
		await sleep(50);
	}
	throw new Error("Cerbos did not start within 30 seconds");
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
	const failed = once(server, "error").then(([error]) => Promise.reject(error));
	const exited = new Promise((resolve) => server.once("exit", resolve));
	const kill = () => server.kill("SIGKILL");
	process.once("exit", kill);
	try {
		await Promise.race([failed, untilServing(socketPath, server).then(() => use(socketPath))]);
		// The decision log is complete once the server has stopped.
		server.kill("SIGTERM");
		await exited;
		return readFileSync(decisionLog, "utf8").trim().split("\n").map(JSON.parse);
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
	const log = await withServer(configuration, async (socketPath) => {
		for (const policy of policies)
			for (const [id, attr] of Object.entries(cases)) {
				const { status, text } = await call(socketPath, "POST", "/api/check/resources", {
					requestId: `${policy}/${id}`,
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
	for (const { checkResources } of log)
		for (const { requestId, evaluationErrors = [] } of checkResources.outputs) {
			const [policy, id] = requestId.split("/");
			for (const { celError } of evaluationErrors)
				answers[policy][id].errors.push(`${celError.expression}: ${celError.message}`);
		}
	return answers;
}
