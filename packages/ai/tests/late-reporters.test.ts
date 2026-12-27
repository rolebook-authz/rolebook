import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolGuardError } from "../src/index.js";

const NODE = process.env.ROLEBOOK_TEST_NODE ?? "node";
const directory = mkdtempSync(join(tmpdir(), "rolebook-ai-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("a reporter that rejects does not end a Node.js process or change a result", async () => {
	const built = await Bun.build({
		entrypoints: [join(import.meta.dir, "fixtures/late-reporters.ts")],
		outdir: directory,
		naming: "probe.mjs",
		target: "node",
	});
	expect(built.success).toBe(true);
	// Inherited options could change what Node.js does with an unhandled rejection.
	const { NODE_OPTIONS: _, ...env } = process.env;
	const result = spawnSync(NODE, [join(directory, "probe.mjs")], { encoding: "utf8", env });
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
	const twice = (path: string, outcome: unknown) => [
		{ path, outcome, reports: 1 },
		{ path, outcome, reports: 1 },
	];
	expect(JSON.parse(result.stdout)).toEqual([
		...twice("tool", "UNAVAILABLE"),
		...twice("tanstack", "UNAVAILABLE"),
		...twice("mcp", {
			content: [{ type: "text", text: new ToolGuardError("INVALID_CONTEXT").message }],
			isError: true,
		}),
		...twice("edit", { status: "committed", receipt: { receiptId: "r1" } }),
	]);
});
