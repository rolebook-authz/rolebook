import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { OfflineResult } from "../src/index.js";
import {
	bundleHeader,
	compactJws,
	createWorld,
	type Json,
	snapshotObject,
} from "./support/world.js";

/*
 * Focused integration with the shared rolebook/scalars-p1/v1 conformance corpus: the same
 * authoritative byte fixtures the P1 package is gated on, read from its committed file (no copy,
 * no competing parser). Every scalar number case is placed at a raw-token position inside a
 * signed bundle's carried context; P1 admission must become a decision and every P1 number
 * rejection must become malformed_bundle.
 */

const CORPUS = join(import.meta.dir, "..", "..", "scalars-p1", "fixtures", "p1-v1.json");

type ByteSpec =
	| { readonly ascii: string; readonly repeat?: number }
	| { readonly hex: string; readonly repeat?: number }
	| { readonly parts: readonly ByteSpec[] };

interface CorpusCase {
	readonly id: string;
	readonly input: ByteSpec;
	readonly bytes?: number;
	readonly limits?: unknown;
	readonly limitsOverride?: unknown;
	readonly limitsRaw?: unknown;
	readonly expect: { readonly value?: Record<string, unknown>; readonly error?: string };
}

/** The corpus byte-spec notation (see its notes), not JSON: ascii, hex and repeated parts. */
function bytesOf(spec: ByteSpec): Buffer {
	if ("parts" in spec) return Buffer.concat(spec.parts.map(bytesOf));
	const once = "ascii" in spec ? Buffer.from(spec.ascii, "latin1") : Buffer.from(spec.hex, "hex");
	return Buffer.concat(Array.from({ length: spec.repeat ?? 1 }, () => once));
}

const NUMBER_ERRORS = new Set(["invalid_json", "number_limit", "number_range", "number_underflow"]);

const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as {
	readonly profile: string;
	readonly cases: readonly CorpusCase[];
};
const numberCases = corpus.cases.filter((entry) => entry.id.startsWith("number."));
const scalar = numberCases.filter(
	(entry) =>
		entry.limits === undefined &&
		entry.limitsOverride === undefined &&
		entry.limitsRaw === undefined &&
		(typeof entry.expect.value?.number === "string" ||
			(entry.expect.error !== undefined && NUMBER_ERRORS.has(entry.expect.error))),
);

const MALFORMED = {
	kind: "no_decision",
	mode: "enforcement",
	reason: "malformed_bundle",
} as const satisfies OfflineResult;

describe("shared P1 conformance corpus at the offline raw-token boundary", () => {
	test("the corpus is the P1 v1 profile and its scalar number cases are all exercised", () => {
		expect(corpus.profile).toBe("rolebook/scalars-p1/v1");
		expect(scalar.length).toBeGreaterThanOrEqual(100);
		// Only cases without a scalar number outcome (for example container values) are left out.
		for (const entry of numberCases)
			if (!scalar.includes(entry))
				expect({ id: entry.id, number: entry.expect.value?.number }).toEqual({
					id: entry.id,
					number: undefined,
				});
	});

	test.each(scalar.map((entry) => [entry.id, entry] as const))("%s", async (_id, entry) => {
		const token = bytesOf(entry.input);
		if (entry.bytes !== undefined) expect(token.length).toBe(entry.bytes);
		const world = createWorld();
		const snapshot = snapshotObject();
		const binding = snapshot.binding as Json;
		const text = JSON.stringify(
			world.bundlePayload({ ...snapshot, binding: { ...binding, context: { n: "__N__" } } }),
		);
		const [before = "", after = ""] = text.split('"__N__"');
		const payload = new Uint8Array(
			Buffer.concat([Buffer.from(before, "utf8"), token, Buffer.from(after, "utf8")]),
		);
		const result = await world
			.verifier()
			.verifySnapshot(
				compactJws(bundleHeader(world.signer.kid), payload, world.signer),
				world.enforcement,
			);
		if (entry.expect.error === undefined)
			expect(result).toEqual(
				expect.objectContaining({ kind: "decision", mode: "enforcement", code: "ALLOWED" }),
			);
		else expect(result).toEqual(MALFORMED);
	});
});
