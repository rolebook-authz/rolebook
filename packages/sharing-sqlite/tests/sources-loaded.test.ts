import { expect, test } from "bun:test";
import { join } from "node:path";

// Bun reports coverage only for files that a run loads. CI runs the slowest test files apart from the
// coverage run, so a source file that only those import would otherwise leave the report unnoticed.
test("the coverage run loads every source file", async () => {
	const source = join(import.meta.dir, "../src");
	const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync(source)];
	expect(files.length).toBeGreaterThan(0);
	for (const file of files) {
		// The worker entry starts its message loop when it loads, and no coverage run has reported it.
		if (file !== "bun-query-worker.ts") await import(join(source, file));
	}
});
