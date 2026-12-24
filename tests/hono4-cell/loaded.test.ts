import { expect, test } from "bun:test";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";

test("this run loads the locked Hono 4 for the package root and a subpath", async () => {
	expect(Hono).toBe((await import("hono-v4")).Hono as unknown as typeof Hono);
	expect(HTTPException).toBe(
		(await import("hono-v4/http-exception")).HTTPException as unknown as typeof HTTPException,
	);
});
