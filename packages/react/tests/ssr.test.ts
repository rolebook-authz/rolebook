import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("server rendering is inert, per provider, and has no in-memory mutation fallback", async () => {
	const script = fileURLToPath(new URL("./fixtures/ssr.tsx", import.meta.url));
	const run = Bun.spawnSync([process.execPath, script], {
		cwd: fileURLToPath(new URL("..", import.meta.url)),
	});
	// React 18 would report a layout effect in a server render here.
	expect(run.stderr.toString()).toBe("");
	const result = JSON.parse(run.stdout.toString()) as {
		html: string[];
		editorHtml: string;
		readsDuringRender: { a: number; b: number };
		sameAccess: boolean;
		sameRunner: boolean;
		scopes: string[];
		hasLocalStorage: boolean;
		outcome: { status: string; code: string };
		sent: number;
	};
	// Rendering reads nothing and writes nothing.
	expect(result.readsDuringRender).toEqual({ a: 0, b: 0 });
	for (const html of result.html) expect(html).toContain("Loading access");
	expect(result.html[0]).toContain("data-rolebook-audit");
	expect(result.editorHtml).toContain("data-rolebook-custom-role-editor");
	// Each provider owns its cache and runner; nothing is shared through module state.
	expect(result.sameAccess).toBe(false);
	expect(result.sameRunner).toBe(false);
	expect(result.scopes).toEqual(["user:a", "user:b"]);
	// No browser storage on the server, and the kit does not fall back to memory: zero sends.
	expect(result.hasLocalStorage).toBe(false);
	expect(result.outcome).toMatchObject({ status: "unavailable", code: "STORAGE_UNAVAILABLE" });
	expect(result.sent).toBe(0);
});
