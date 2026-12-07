import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

test("the SQL suites exercise the pinned 13-case hierarchy readmission corpus", () => {
	const bytes = readFileSync(new URL("../fixtures/hierarchy-readmission-v1.json", import.meta.url));
	expect(JSON.parse(bytes.toString()).cases).toHaveLength(13);
	expect(createHash("sha256").update(bytes).digest("hex")).toBe(
		"4d4f1b5ba5796639d122664b63de82ade01f60e367f2d3b0856bc9c9f53ad129",
	);
});
