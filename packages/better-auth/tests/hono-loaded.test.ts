import { expect, test } from "bun:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

/** The normal run must load Hono 5. `test:hono4` does not run this file. */
// Hono does not export its manifest, so the specifier is a variable that TypeScript does not resolve.
const honoManifest: string = "hono/package.json";

test("this run loads Hono 5 for the package root and a subpath", async () => {
	const { version } = (await import(honoManifest)) as { version: string };
	expect(Number.parseInt(version, 10)).toBe(5);
	expect(Hono).not.toBe((await import("hono-v4")).Hono as unknown as typeof Hono);
	expect(HTTPException).not.toBe(
		(await import("hono-v4/http-exception")).HTTPException as unknown as typeof HTTPException,
	);
});
