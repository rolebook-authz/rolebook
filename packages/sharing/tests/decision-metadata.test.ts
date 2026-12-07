import { expect, test } from "bun:test";
import {
	ConsistencyUnavailableError,
	captureAuthorizationDecisionMetadata,
} from "../src/decision-metadata.js";

const evidence = () => ({
	schemaVersion: 1,
	scopeId: "scope",
	authorityEpoch: "epoch",
	policyVersion: "v1",
	revisions: [{ domain: "policy", scope: "environment", revision: "1" }],
	evaluatedAt: "2026-11-08T00:00:00.000Z",
	consistency: {
		mode: "consistentLocalSnapshot",
		snapshotId: "1:2:",
		snapshotObservedAt: "2026-11-08T00:00:00.000Z",
	},
});

test("D2a metadata capture validates and detaches immutable versioned evidence", () => {
	const input = evidence();
	const captured = captureAuthorizationDecisionMetadata(input);
	const revision = input.revisions[0];
	if (!revision) throw new Error("Missing fixture revision");
	revision.revision = "99";
	expect(captured.revisions[0]?.revision).toBe("1");
	expect(Object.isFrozen(captured.consistency)).toBe(true);
	expect(Object.isFrozen(captured.revisions[0])).toBe(true);
	expect(
		captureAuthorizationDecisionMetadata({
			...evidence(),
			consistency: {
				mode: "boundedStale",
				authorityReadAt: "2026-11-08T00:00:00.000Z",
				maxAgeMs: 100,
			},
		}).consistency.mode,
	).toBe("boundedStale");
});

test("D2a rejects unknown schemas/modes, malformed timestamps and ambiguous revisions", () => {
	for (const invalid of [
		{ ...evidence(), schemaVersion: 2 },
		{ ...evidence(), scopeId: "" },
		{ ...evidence(), evaluatedAt: "tomorrow" },
		{ ...evidence(), extra: "unknown" },
		{ ...evidence(), revisions: [] },
		{ ...evidence(), revisions: [...evidence().revisions, ...evidence().revisions] },
		{ ...evidence(), consistency: { mode: "atLeast" } },
		{
			...evidence(),
			consistency: {
				mode: "boundedStale",
				authorityReadAt: "2026-11-07T00:00:00.000Z",
				maxAgeMs: 0,
			},
		},
		{
			...evidence(),
			consistency: {
				mode: "boundedStale",
				authorityReadAt: "2026-11-09T00:00:00.000Z",
				maxAgeMs: 1000,
			},
		},
		{
			...evidence(),
			consistency: {
				mode: "boundedStale",
				authorityReadAt: "2026-11-08T00:00:00.000Z",
				maxAgeMs: -1,
			},
		},
	])
		expect(() => captureAuthorizationDecisionMetadata(invalid)).toThrow(TypeError);
});

test("consistency failures have a stable non-authorization error code", () => {
	const error = new ConsistencyUnavailableError("projection_expired");
	const caught: unknown = error;
	expect(caught).toBeInstanceOf(Error);
	expect(error.code).toBe("CONSISTENCY_UNAVAILABLE");
	expect(error.reason).toBe("projection_expired");
	expect("allowed" in error).toBe(false);
});
