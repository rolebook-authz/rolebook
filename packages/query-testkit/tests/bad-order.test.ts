import { expect, test } from "bun:test";
import { compareAuthorizedList } from "../src/index.js";
import { collect, documentCandidate, listedCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

// Merge case 12: swap two expected keys across a page boundary.
test("bad-order: ORDER names the second observed key; the control passes", async () => {
	const size = 2;
	const control = documentCandidate();
	const { page: keys } = await collect(control, size);
	const swapped = keys.slice();
	[swapped[size - 1], swapped[size]] = [swapped[size] as string, swapped[size - 1] as string];
	expect(swapped).toEqual(["d2", "d5", "d4", "d1"]);

	const passing = await compareAuthorizedList({
		oracle: documentOracle(),
		candidate: control,
		size,
		maxPages: 10,
	});
	expect(passing).toEqual({ passed: true, findings: [] });

	const report = await compareAuthorizedList({
		oracle: documentOracle(),
		candidate: listedCandidate(swapped),
		size,
		maxPages: 10,
	});
	expect(report).toEqual({
		passed: false,
		findings: [
			{ code: "ORDER", operation: "page", key: "d4" },
			{ code: "ORDER", operation: "pageWithTotal", key: "d4" },
		],
	});
});

test("an unexpected repeated key reports unexpected, duplicate and order in that order", async () => {
	const report = await compareAuthorizedList({
		oracle: documentOracle(),
		candidate: listedCandidate(["d2", "d4", "x", "x", "d5", "d1", "d2"]),
		size: 100,
		maxPages: 10,
	});
	const page = report.findings.filter((finding) => finding.operation === "page");
	expect(page).toEqual([
		{ code: "UNEXPECTED_KEY", operation: "page", key: "x" },
		{ code: "UNEXPECTED_KEY", operation: "page", key: "x" },
		{ code: "DUPLICATE", operation: "page", key: "x" },
		{ code: "DUPLICATE", operation: "page", key: "d2" },
		{ code: "ORDER", operation: "page", key: "d2" },
	]);
	expect(report.findings.filter((finding) => finding.operation === "count")).toEqual([
		{ code: "TOTAL", operation: "count" },
	]);
});

test("missing keys follow reference order after a successful end", async () => {
	const report = await compareAuthorizedList({
		oracle: documentOracle(),
		candidate: listedCandidate(["d4"]),
		size: 2,
		maxPages: 10,
	});
	expect(report.findings).toEqual([
		{ code: "MISSING_KEY", operation: "page", key: "d2" },
		{ code: "MISSING_KEY", operation: "page", key: "d5" },
		{ code: "MISSING_KEY", operation: "page", key: "d1" },
		{ code: "TOTAL", operation: "count" },
		{ code: "TOTAL", operation: "pageWithTotal" },
		{ code: "PAGE_SHAPE", operation: "pageWithTotal" },
	]);
});
