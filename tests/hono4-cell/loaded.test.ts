import { expect, test } from "bun:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

// Hono does not export its manifest, so the specifier is a variable that TypeScript does not resolve.
const honoManifest: string = "hono/package.json";

test("this run loads the locked Hono 4 for the package root and a subpath", async () => {
	const { version } = (await import(honoManifest)) as { version: string };
	expect(version).toBe("4.12.34");
	expect(Hono).toBe((await import("hono-v4")).Hono as unknown as typeof Hono);
	expect(HTTPException).toBe(
		(await import("hono-v4/http-exception")).HTTPException as unknown as typeof HTTPException,
	);
});

test("a wildcard export is redirected to the locked Hono 4", async () => {
	const { parse } = await import("hono/utils/cookie");
	expect(parse).toBe((await import("hono-v4/utils/cookie")).parse as unknown as typeof parse);
});

// The second import matters: a mock whose factory throws synchronously fails only the first one.
test.each(["hono/mount", "hono/utils/mount"])(
	"%s, which only Hono 5 exports, fails on every import",
	async (specifier) => {
		const absent = `${specifier} is absent from hono@4.12.34`;
		for (const attempt of [1, 2])
			await expect(import(specifier), `import ${attempt}`).rejects.toThrow(absent);
	},
);
