/**
 * The frozen four/five-hop loader. Authorization stays in the Teams owner tests.
 * Invalid documents are copies in memory; this file does not write the fixture.
 */
import { describe, expect, test } from "bun:test";
import {
	AcceptanceFixtureError,
	readAcceptanceFixture,
} from "../prototypes/relationship-acceptance/fixture.js";
import {
	decodeFrozenLineageHopCases,
	FIVE_HOP_CASE_ID,
	FOUR_HOP_CASE_ID,
	frozenLineageHopCases,
} from "../prototypes/relationship-acceptance/lineage-hop-cases.js";

type LooseCase = {
	id: string;
	kind: string;
	policy: string;
	requires: string[];
	assignments: Record<string, unknown>[];
	checks: Record<string, unknown>[];
};

type LooseFixture = {
	policies: Record<string, unknown>;
	cases: LooseCase[];
};

function document(): LooseFixture {
	return structuredClone(readAcceptanceFixture()) as unknown as LooseFixture;
}

function hop(fixture: LooseFixture, id: string): LooseCase {
	const found = fixture.cases.find((entry) => entry.id === id);
	if (found === undefined) throw new Error(`missing ${id}`);
	return found;
}

describe("frozen lineage hop case loader", () => {
	test("names flat-org and the P0 four-hop allow and five-hop refusal", () => {
		const loaded = frozenLineageHopCases();
		expect(decodeFrozenLineageHopCases(structuredClone(readAcceptanceFixture()))).toEqual(loaded);
		expect(loaded.policy.version).toBe("a71-flat-org");
		expect(loaded.policy.roles).toHaveProperty("document_viewer");
		expect(loaded.policy.resources).toHaveProperty("document");
		expect(loaded.four).toMatchObject({
			id: FOUR_HOP_CASE_ID,
			policyName: "flat-org",
			permission: "document:read",
			expected: { code: "ALLOWED", role: "document_viewer", via: { type: "team", id: "g4" } },
		});
		expect(loaded.four.lineage.parents).toHaveLength(4);
		expect(loaded.five).toMatchObject({
			id: FIVE_HOP_CASE_ID,
			policyName: "flat-org",
			expected: { unavailable: "lineage_depth_exceeded" },
		});
		expect(loaded.five.lineage.parents).toHaveLength(5);
		expect(loaded.five.principals).toEqual([]);
		expect(loaded.four.principals).toHaveLength(5);
	});

	test("rejects an invalid shape before any authorization", () => {
		expect(() => decodeFrozenLineageHopCases({})).toThrow(AcceptanceFixtureError);

		const missing = document();
		missing.cases = missing.cases.filter((entry) => entry.id !== FOUR_HOP_CASE_ID);
		expect(() => decodeFrozenLineageHopCases(missing)).toThrow(`missing ${FOUR_HOP_CASE_ID}`);

		const wrongPolicy = document();
		hop(wrongPolicy, FOUR_HOP_CASE_ID).policy = "sharing-flat";
		expect(() => decodeFrozenLineageHopCases(wrongPolicy)).toThrow(`${FOUR_HOP_CASE_ID} policy`);

		const grid = document();
		hop(grid, FOUR_HOP_CASE_ID).assignments = [
			{
				grid: {
					subjects: ["team:g4"],
					role: "document_viewer",
					on: ["document:d1"],
					appliesTo: "self",
				},
			},
		];
		expect(() => decodeFrozenLineageHopCases(grid)).toThrow(`${FOUR_HOP_CASE_ID} assignments`);

		const noLineage = document();
		const check = hop(noLineage, FOUR_HOP_CASE_ID).checks[0];
		if (check === undefined) throw new Error("missing check");
		delete check.lineage;
		expect(() => decodeFrozenLineageHopCases(noLineage)).toThrow(`${FOUR_HOP_CASE_ID} checks`);

		const denied = document();
		const deniedCheck = hop(denied, FOUR_HOP_CASE_ID).checks[0];
		if (deniedCheck === undefined) throw new Error("missing check");
		deniedCheck.expected = { code: "NOT_GRANTED" };
		expect(() => decodeFrozenLineageHopCases(denied)).toThrow(
			`${FOUR_HOP_CASE_ID} is not an allow`,
		);

		const capped = document();
		const cappedCheck = hop(capped, FIVE_HOP_CASE_ID).checks[0];
		if (cappedCheck === undefined) throw new Error("missing check");
		cappedCheck.expected = { unavailable: "principal_cap" };
		expect(() => decodeFrozenLineageHopCases(capped)).toThrow(
			`${FIVE_HOP_CASE_ID} is not a refusal`,
		);

		const derived = document();
		derived.cases = derived.cases.filter(
			(entry) => entry.id === FOUR_HOP_CASE_ID || entry.id === FIVE_HOP_CASE_ID,
		);
		for (const entry of derived.cases)
			entry.requires = ["core.recursive-ancestry/1", "sharing.group-lineage/1"];
		delete derived.policies["nested-folders"];
		derived.policies["flat-org"] = { sameAs: "sharing-flat", recursive: ["document"] };
		expect(() => decodeFrozenLineageHopCases(derived)).toThrow("flat-org is derived");

		const unversioned = document();
		const named = unversioned.policies["flat-org"] as { version?: string };
		delete named.version;
		expect(decodeFrozenLineageHopCases(unversioned).policy.version).toBeUndefined();
	});
});
