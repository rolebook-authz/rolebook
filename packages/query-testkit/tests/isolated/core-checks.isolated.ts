import { expect, mock, test } from "bun:test";
import * as core from "@rolebook/core";
import type { QueryCandidate, QueryOracle } from "../../src/index.js";
import { documentOracle } from "../reference.js";

// Run only by tests/adversarial.test.ts, in its own `bun test` process, so this module-wide mock of
// Rolebook Core is invisible to every other test (adapter data contract, rule 8). The file name
// does not match Bun's test patterns, so `bun test tests` never loads it in the shared process.

const real = { ...core };
const checked: string[] = [];
await mock.module("@rolebook/core", () => ({
	...real,
	createAuthorizer: (policy: Parameters<typeof real.createAuthorizer>[0]) => {
		const authorizer = real.createAuthorizer(policy);
		return {
			...authorizer,
			bind: (binding: Parameters<typeof authorizer.bind>[0]) => {
				const bound = authorizer.bind(binding);
				return {
					...bound,
					check: (request: Parameters<typeof bound.check>[0]) => {
						checked.push(request.resource.ref.id);
						return bound.check(request);
					},
				};
			},
		};
	},
}));
// Imported after the mock is installed, so the runner binds to the mocked module.
const { compareAuthorizedList } = await import("../../src/index.js");

test("Core checks every loaded row after an earlier row failed", async () => {
	const base = documentOracle();
	const oracle: QueryOracle = {
		...base,
		load: async (key) => {
			if (key === "d3") throw { code: "RESOURCE_INVALID" };
			return base.load(key);
		},
	};
	const fail = async () =>
		Promise.reject(Object.assign(new Error("refused"), { code: "RESOURCE_INVALID" }));
	const candidate: QueryCandidate = { page: fail, count: fail, pageWithTotal: fail };
	expect(await compareAuthorizedList({ oracle, candidate, size: 2, maxPages: 10 })).toEqual({
		passed: true,
		findings: [],
	});
	// d3 failed to load; every later row (d2, d4, d5, d1) was still checked by Core.
	expect(checked).toEqual(["d2", "d4", "d5", "d1"]);
});
