import { expect, test } from "bun:test";
import { compareAuthorizedList } from "../src/index.js";
import { listedCandidate } from "./candidates.js";
import { documentOracle } from "./reference.js";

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
