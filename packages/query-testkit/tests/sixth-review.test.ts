import { describe, expect, test } from "bun:test";
import {
	compareAuthorizedList,
	type QueryCandidate,
	type QueryCase,
	type QueryOracle,
} from "../src/index.js";
import { documentCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

// Regressions for the sixth PR 1A review, pinned to amendment 25 of the adapter data contract
// (2026-12-11): a present refusal map, even an own `undefined`, must be a record.

const control = documentCandidate();
const base = documentOracle();

function coded(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** Adapters whose every method is a getter that counts its lookups. */
function watched() {
	const lookups: string[] = [];
	const watch = <T extends object>(target: T, label: string): T => {
		const proxy: Record<string, unknown> = {};
		for (const name of Object.keys(target))
			Object.defineProperty(proxy, name, {
				get() {
					lookups.push(`${label}.${name}`);
					return (target as Record<string, unknown>)[name];
				},
			});
		return proxy as T;
	};
	return {
		lookups,
		oracle: watch<QueryOracle>({ ...base }, "oracle"),
		candidate: watch<QueryCandidate>({ ...control }, "candidate"),
	};
}

describe("expectedRefusals: an own undefined is a present map (amendment 25)", () => {
	test("an own undefined expectedRefusals rejects before any method is looked up", async () => {
		const { lookups, oracle, candidate } = watched();
		const input = {
			oracle,
			candidate,
			size: 2,
			maxPages: 10,
			expectedRefusals: undefined,
		} as unknown as QueryCase;
		await expect(compareAuthorizedList(input)).rejects.toThrow(
			/expectedRefusals must be an object/,
		);
		expect(lookups).toEqual([]);
	});

	test("an omitted expectedRefusals declares nothing", async () => {
		const { lookups, oracle, candidate } = watched();
		expect(await compareAuthorizedList({ oracle, candidate, size: 2, maxPages: 10 })).toEqual({
			passed: true,
			findings: [],
		});
		expect(lookups.length).toBeGreaterThan(0);
	});

	test("an inherited map still declares nothing", async () => {
		const refusing: QueryCandidate = {
			...control,
			page: async () => Promise.reject(coded("BUDGET_EXCEEDED")),
		};
		const input = Object.assign(Object.create({ expectedRefusals: { page: "BUDGET_EXCEEDED" } }), {
			oracle: base,
			candidate: refusing,
			size: 2,
			maxPages: 10,
		}) as QueryCase;
		expect((await compareAuthorizedList(input)).findings).toEqual([
			{ code: "UNEXPECTED_FAILURE", operation: "page" },
		]);
	});

	test("an inherited undefined map declares nothing", async () => {
		const input = Object.assign(Object.create({ expectedRefusals: undefined }), {
			oracle: base,
			candidate: control,
			size: 2,
			maxPages: 10,
		}) as QueryCase;
		expect(await compareAuthorizedList(input)).toEqual({ passed: true, findings: [] });
	});
});
