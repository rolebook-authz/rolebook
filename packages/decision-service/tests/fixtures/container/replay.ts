// Replays the shared wire conformance corpus (`sdks/conformance/decision-service-v1.json`) from the
// service side against a running decision-service listener over a real socket, as the container
// smoke test does: health and readiness answer 200, every request an SDK must send is admitted
// (a well-formed decision or batch under the reference response parser), every input the SDKs
// refuse locally is refused by the service, and a missing credential is unauthenticated.
//
//   bun packages/decision-service/tests/fixtures/container/replay.ts http://127.0.0.1:<port>
//
// The listener must be configured like `decision-service.mjs` in this folder.

import { readFileSync } from "node:fs";
import {
	parseBatchResponse,
	parseSingleResponse,
	V1_MEDIA_TYPE,
	type WireResponse,
} from "../sdk-response-parser.js";

interface Vector {
	readonly name: string;
	readonly operation: "check" | "checkBatch";
	readonly scopeId: string;
	readonly input: Record<string, unknown>;
	readonly expectedRequest: {
		readonly method: string;
		readonly path: string;
		readonly body: Record<string, unknown>;
	};
}

interface Corpus {
	readonly client: { readonly token: string };
	readonly vectors: readonly Vector[];
	readonly invalidInputs: readonly {
		readonly name: string;
		readonly operation: "check" | "checkBatch";
		readonly scopeId: string;
		readonly input: Record<string, unknown>;
	}[];
}

const HEADER = {
	contract: "rolebook/decision-service/v1",
	semanticProfile: "rolebook/core-v4",
	scalarProfile: "rolebook/scalars-p1/v1",
	model: { kind: "current" },
	freshness: { kind: "captured_inputs" },
} as const;

const base = process.argv[2];
if (base === undefined || !/^https?:\/\/[^/]+$/.test(base)) {
	process.stderr.write("usage: replay.ts <http://host:port>\n");
	process.exit(2);
}

const corpus = JSON.parse(
	readFileSync(
		new URL("../../../../../sdks/conformance/decision-service-v1.json", import.meta.url),
		"utf8",
	),
) as Corpus;

const failures: string[] = [];
const fail = (message: string): void => void failures.push(message);

async function send(
	path: string,
	body: unknown,
	authorization: string | undefined,
): Promise<WireResponse> {
	const headers: Record<string, string> = { "content-type": V1_MEDIA_TYPE, accept: V1_MEDIA_TYPE };
	if (authorization !== undefined) headers["authorization"] = authorization;
	const response = await fetch(`${base}${path}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
	});
	return { status: response.status, headers: response.headers, body: await response.text() };
}

function parse(operation: Vector["operation"], response: WireResponse) {
	return operation === "check" ? parseSingleResponse(response) : parseBatchResponse(response);
}

const token = `Bearer ${corpus.client.token}`;

for (const route of ["/healthz", "/readyz"]) {
	const response = await fetch(`${base}${route}`, { signal: AbortSignal.timeout(10_000) });
	await response.body?.cancel();
	if (response.status !== 200) fail(`${route}: status ${response.status}`);
}

for (const vector of corpus.vectors) {
	const { method, path, body } = vector.expectedRequest;
	if (method !== "POST" || path !== `/v1/scopes/${vector.scopeId}/decisions:${vector.operation}`) {
		fail(`${vector.name}: unexpected request line ${method} ${path}`);
		continue;
	}
	try {
		const response = await send(path, body, token);
		const parsed = parse(vector.operation, response);
		const kind = vector.operation === "check" ? "decision" : "batch";
		if (response.status !== 200 || parsed.kind !== kind) {
			fail(`${vector.name}: ${response.status} ${parsed.kind}, expected 200 ${kind}`);
			continue;
		}
		if (parsed.kind === "batch") {
			const requested = (vector.input["checks"] as { id: string }[]).map((entry) => entry.id);
			const returned = parsed.results.map((entry) => entry.id);
			if (JSON.stringify(requested) !== JSON.stringify(returned))
				fail(`${vector.name}: batch ids ${returned.join(",")} != ${requested.join(",")}`);
		}
	} catch (error) {
		fail(`${vector.name}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

for (const invalid of corpus.invalidInputs) {
	const path = `/v1/scopes/${invalid.scopeId}/decisions:${invalid.operation}`;
	try {
		const response = await send(path, { ...HEADER, ...invalid.input }, token);
		const parsed = parse(invalid.operation, response);
		if (parsed.kind !== "no_decision" || ![400, 404].includes(response.status))
			fail(`${invalid.name}: ${response.status} ${parsed.kind}, expected 400/404 no_decision`);
	} catch (error) {
		fail(`${invalid.name}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

{
	const first = corpus.vectors.find((vector) => vector.operation === "check");
	if (first === undefined) fail("the corpus has no check vector");
	else {
		const response = await send(first.expectedRequest.path, first.expectedRequest.body, undefined);
		const parsed = parseSingleResponse(response);
		if (
			response.status !== 401 ||
			parsed.kind !== "no_decision" ||
			parsed.error !== "unauthenticated"
		)
			fail(`missing credential: ${response.status} ${parsed.kind}, expected 401 unauthenticated`);
	}
}

const total = corpus.vectors.length + corpus.invalidInputs.length;
if (failures.length > 0) {
	process.stderr.write(`${failures.join("\n")}\n`);
	process.stderr.write(`decision-service replay: ${failures.length} failure(s)\n`);
	process.exit(1);
}
process.stdout.write(
	`decision-service replay: ${corpus.vectors.length} vectors admitted, ` +
		`${corpus.invalidInputs.length} invalid inputs refused (${total} total) at ${base}\n`,
);
