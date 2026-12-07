import { expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("the built package does not import sharing or node at runtime", async () => {
	const root = fileURLToPath(new URL("../dist/", import.meta.url));
	const files = await Array.fromAsync(new Bun.Glob("**/*.js").scan({ cwd: root }));
	expect(files.length).toBeGreaterThan(0);
	for (const file of files) {
		const source = await Bun.file(join(root, file)).text();
		expect(source.includes('"@rolebook/sharing"')).toBe(false);
		expect(source.includes('from "node:')).toBe(false);
	}
});
