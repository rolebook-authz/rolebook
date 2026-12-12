import { describe, expect, test } from "bun:test";
import { compareAuthorizedList, type QueryCandidate, type QueryFinding } from "../src/index.js";
import { documentCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

// Merge case 13. Each broken traversal must terminate with exactly its finding and no spurious
// missing keys; the other operations delegate to the correct candidate.

const control = documentCandidate();

function withPage(page: QueryCandidate["page"]): QueryCandidate {
	return { page, count: () => control.count(), pageWithTotal: control.pageWithTotal };
}

function withExact(pageWithTotal: (size: number, after: string | null) => Promise<unknown>) {
	return {
		page: control.page,
		count: () => control.count(),
		pageWithTotal,
	} as unknown as QueryCandidate;
}

async function run(candidate: QueryCandidate, size = 2, maxPages = 25): Promise<QueryFinding[]> {
	const report = await compareAuthorizedList({
		oracle: documentOracle(),
		candidate,
		size,
		maxPages,
	});
	return [...report.findings];
}

describe("broken-cursor (merge case 13)", () => {
	test("the control passes", async () => {
		expect(await run(control)).toEqual([]);
	});

	test("a repeated cursor is CURSOR_PROGRESS", async () => {
		let calls = 0;
		const findings = await run(
			withPage(async () => {
				calls += 1;
				return { keys: [], state: "incomplete", cursor: "same" };
			}),
		);
		expect(findings).toEqual([{ code: "CURSOR_PROGRESS", operation: "page" }]);
		expect(calls).toBe(2);
	});

	test("a cursor that returns to an earlier token is CURSOR_PROGRESS", async () => {
		const tokens = ["t1", "t2", "t1"];
		let call = 0;
		const findings = await run(
			withPage(async () => ({ keys: [], state: "incomplete", cursor: tokens[call++] as string })),
		);
		expect(findings).toEqual([{ code: "CURSOR_PROGRESS", operation: "page" }]);
	});

	test("distinct never-ending empty resumes stop at maxPages with TRAVERSAL_LIMIT", async () => {
		let calls = 0;
		const findings = await run(
			withPage(async () => {
				calls += 1;
				return { keys: [], state: "incomplete", cursor: `resume-${calls}` };
			}),
			2,
			40,
		);
		expect(findings).toEqual([{ code: "TRAVERSAL_LIMIT", operation: "page" }]);
		expect(calls).toBe(40);
	});

	const malformed: Record<string, unknown> = {
		"a null more token": { keys: ["d2", "d4"], state: "more", cursor: null },
		"an empty more token": { keys: ["d2", "d4"], state: "more", cursor: "" },
		"an oversize page": { keys: ["d2", "d4", "d5"], state: "more", cursor: "c" },
		"a sparse page": {
			keys: Object.assign(new Array<string>(2), { 1: "d4" }),
			state: "more",
			cursor: "c",
		},
		"a short more page": { keys: ["d2"], state: "more", cursor: "c" },
		"a non-string key": { keys: ["d2", 4], state: "more", cursor: "c" },
		"a missing key list": { state: "end", cursor: null },
		"an end with a cursor": { keys: [], state: "end", cursor: "c" },
		"an unknown state": { keys: [], state: "done", cursor: null },
		"an incomplete page without a token": { keys: [], state: "incomplete", cursor: null },
		"a null page": null,
	};
	for (const [name, page] of Object.entries(malformed)) {
		test(`${name} is PAGE_SHAPE and stops the traversal`, async () => {
			let calls = 0;
			const findings = await run(
				withPage(async () => {
					calls += 1;
					return page as never;
				}),
			);
			expect(findings).toEqual([{ code: "PAGE_SHAPE", operation: "page" }]);
			expect(calls).toBe(1);
		});
	}

	test("an incomplete pageWithTotal is PAGE_SHAPE even with the correct total", async () => {
		const findings = await run(
			withExact(async () => ({ page: { keys: [], state: "incomplete", cursor: "z" }, total: 4n })),
		);
		expect(findings).toEqual([{ code: "PAGE_SHAPE", operation: "pageWithTotal" }]);
	});

	test("a premature short exact page is PAGE_SHAPE without missing keys", async () => {
		const findings = await run(
			withExact(async () => ({ page: { keys: ["d2"], state: "end", cursor: null }, total: 4n })),
		);
		expect(findings).toEqual([{ code: "PAGE_SHAPE", operation: "pageWithTotal" }]);
	});

	test("an exact page that claims more after the last key is PAGE_SHAPE", async () => {
		const findings = await run(
			withExact(async (_size, after) =>
				after === null
					? { page: { keys: ["d2", "d4"], state: "more", cursor: "x1" }, total: 4n }
					: { page: { keys: ["d5", "d1"], state: "more", cursor: "x2" }, total: 4n },
			),
		);
		expect(findings).toEqual([{ code: "PAGE_SHAPE", operation: "pageWithTotal" }]);
	});

	test("a missing or non-object pageWithTotal envelope is PAGE_SHAPE", async () => {
		expect(await run(withExact(async () => undefined))).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		expect(await run(withExact(async () => "page"))).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
		expect(await run(withExact(async () => ({ total: 4n })))).toEqual([
			{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
		]);
	});

	test("an end page may be full", async () => {
		const findings = await run(
			withPage(async () => ({ keys: ["d2", "d4", "d5", "d1"], state: "end", cursor: null })),
			4,
		);
		expect(findings).toEqual([]);
	});
});
