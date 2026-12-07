// The shared wire conformance corpus (`sdks/conformance/decision-service-v1.json`) checked from the
// service side: every request the SDKs must send is admitted by the real service, directly and
// through the hardened sidecar listener over a socket; every invalid input the SDKs refuse locally
// is also refused by the service; and every recorded response classifies as the corpus states
// under the independent reference response parser.

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createDecisionServer, type DecisionServer } from "../src/server/index.js";
import {
	parseBatchResponse,
	parseSingleResponse,
	SdkResponseError,
	type WireResponse,
} from "./fixtures/sdk-response-parser.js";
import { ALICE_TOKEN, cleanup, MEDIA, post, setup } from "./helpers.js";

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
	readonly response: {
		readonly status: number;
		readonly headers: Record<string, string>;
		readonly body: string;
		readonly delayMs?: number;
	};
	readonly expected: Record<string, unknown> & { readonly outcome: string };
	readonly enforce: string | Record<string, string>;
}

interface Corpus {
	readonly corpus: string;
	readonly version: number;
	readonly contract: string;
	readonly scalarProfile: string;
	readonly mediaType: string;
	readonly vectors: readonly Vector[];
	readonly invalidInputs: readonly {
		readonly name: string;
		readonly operation: "check" | "checkBatch";
		readonly scopeId: string;
		readonly input: Record<string, unknown>;
	}[];
}

const corpus = JSON.parse(
	readFileSync(
		new URL("../../../sdks/conformance/decision-service-v1.json", import.meta.url),
		"utf8",
	),
) as Corpus;

const servers: DecisionServer[] = [];
afterEach(async () => {
	await Promise.all([...servers.splice(0).map((server) => server.close()), cleanup()]);
});

function wire(response: Vector["response"]): WireResponse {
	return { status: response.status, headers: new Headers(response.headers), body: response.body };
}

/** The client-side classification the corpus records, derived with the reference parser. */
function classify(vector: Vector): Record<string, unknown> {
	try {
		if (vector.operation === "check") {
			const parsed = parseSingleResponse(wire(vector.response));
			if (parsed.kind === "no_decision")
				return {
					outcome: "no_decision",
					error: parsed.error,
					status: vector.response.status,
					...(parsed.requestId === undefined ? {} : { requestId: parsed.requestId }),
				};
			return {
				outcome: parsed.allowed ? "allowed" : "denied",
				code: parsed.code,
				requestId: parsed.requestId,
				observedAtMs: parsed.consistency.observedAtMs,
				evaluatedAtMs: parsed.consistency.evaluatedAtMs,
			};
		}
		const parsed = parseBatchResponse(wire(vector.response));
		if (parsed.kind === "no_decision")
			return {
				outcome: "no_decision",
				error: parsed.error,
				status: vector.response.status,
				...(parsed.requestId === undefined ? {} : { requestId: parsed.requestId }),
			};
		// A client also requires exactly the requested ids, in input order.
		const requested = (vector.input["checks"] as { id: string }[]).map((entry) => entry.id);
		const returned = parsed.results.map((entry) => entry.id);
		if (JSON.stringify(requested) !== JSON.stringify(returned))
			throw new SdkResponseError("results do not match the requested ids");
		return {
			outcome: "batch",
			requestId: parsed.requestId,
			results: parsed.results.map(({ id, result }) =>
				result.kind === "no_decision"
					? { id, outcome: "no_decision", error: result.error }
					: { id, outcome: result.allowed ? "allowed" : "denied", code: result.code },
			),
		};
	} catch (error) {
		if (error instanceof SdkResponseError) return { outcome: "unavailable" };
		throw error;
	}
}

/** Only the fields the corpus states are compared. */
function subset(actual: Record<string, unknown>, expected: Record<string, unknown>) {
	return Object.fromEntries(Object.keys(expected).map((key) => [key, actual[key]]));
}

function path(operation: "check" | "checkBatch", scopeId: string): string {
	return `/v1/scopes/${scopeId}/decisions:${operation}`;
}

describe("S14 wire conformance corpus", () => {
	test("the corpus header names this contract and profile", () => {
		expect(corpus.corpus).toBe("rolebook/decision-service-conformance");
		expect(corpus.version).toBe(1);
		expect(corpus.contract).toBe("rolebook/decision-service/v1");
		expect(corpus.scalarProfile).toBe("rolebook/scalars-p1/v1");
		expect(corpus.mediaType).toBe(MEDIA);
		expect(new Set(corpus.vectors.map((vector) => vector.name)).size).toBe(corpus.vectors.length);
	});

	test("every recorded response classifies as stated under the reference parser", () => {
		for (const vector of corpus.vectors) {
			if (vector.response.delayMs !== undefined) {
				// The body is valid; the client's own deadline makes it unavailable.
				expect(vector.expected.outcome).toBe("unavailable");
				expect(classify(vector).outcome).not.toBe("unavailable");
				continue;
			}
			const actual = classify(vector);
			expect({ name: vector.name, ...subset(actual, vector.expected) }).toEqual({
				name: vector.name,
				...vector.expected,
			});
		}
	});

	test("enforce permits exactly the allowed outcomes", () => {
		for (const vector of corpus.vectors) {
			if (typeof vector.enforce === "string") {
				expect([vector.name, vector.enforce]).toEqual([
					vector.name,
					vector.expected.outcome === "allowed" ? "permit" : "refuse",
				]);
				continue;
			}
			const results = (vector.expected["results"] ?? []) as { id: string; outcome: string }[];
			for (const [id, verdict] of Object.entries(vector.enforce)) {
				const item = results.find((result) => result.id === id);
				expect([vector.name, id, verdict]).toEqual([
					vector.name,
					id,
					item?.outcome === "allowed" ? "permit" : "refuse",
				]);
			}
		}
	});

	test("every request the SDKs send is admitted by the real service", async () => {
		const harness = setup();
		for (const vector of corpus.vectors) {
			expect(vector.expectedRequest.method).toBe("POST");
			expect(vector.expectedRequest.path).toBe(path(vector.operation, vector.scopeId));
			const response = await harness.service.fetch(
				post(vector.expectedRequest.path, vector.expectedRequest.body, { token: ALICE_TOKEN }),
			);
			const body = (await response.json()) as Record<string, unknown>;
			expect([vector.name, response.status]).toEqual([vector.name, 200]);
			expect(body["kind"]).toBe(vector.operation === "check" ? "decision" : "batch");
		}
	});

	test("the same requests are admitted through the sidecar listener over a socket", async () => {
		const harness = setup();
		const server = createDecisionServer({ service: harness.service });
		servers.push(server);
		const { port } = await server.listen({ port: 0, host: "127.0.0.1" });
		for (const vector of corpus.vectors) {
			const response = await fetch(`http://127.0.0.1:${port}${vector.expectedRequest.path}`, {
				method: "POST",
				headers: { authorization: ALICE_TOKEN, "content-type": MEDIA, accept: MEDIA },
				body: JSON.stringify(vector.expectedRequest.body),
			});
			const text = await response.text();
			const parsed =
				vector.operation === "check"
					? parseSingleResponse({ status: response.status, headers: response.headers, body: text })
					: parseBatchResponse({ status: response.status, headers: response.headers, body: text });
			expect([vector.name, response.status, parsed.kind]).toEqual([
				vector.name,
				200,
				vector.operation === "check" ? "decision" : "batch",
			]);
		}
	});

	test("every input the SDKs refuse locally is also refused by the service", async () => {
		const harness = setup();
		for (const invalid of corpus.invalidInputs) {
			const response = await harness.service.fetch(
				post(
					path(invalid.operation, invalid.scopeId),
					{
						contract: "rolebook/decision-service/v1",
						semanticProfile: "rolebook/core-v4",
						scalarProfile: "rolebook/scalars-p1/v1",
						model: { kind: "current" },
						freshness: { kind: "captured_inputs" },
						...invalid.input,
					},
					{ token: ALICE_TOKEN },
				),
			);
			const body = (await response.json()) as Record<string, unknown>;
			expect([invalid.name, body["kind"]]).toEqual([invalid.name, "no_decision"]);
			expect([404, 400]).toContain(response.status);
		}
		expect(harness.calls).toHaveLength(0);
	});
});
