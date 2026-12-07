// The docs snippet checker's list of public entry points must match the package manifests.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkEntryPointList, ENTRY_POINTS } from "./check-snippets";

const REPO = resolve(import.meta.dir, "..", "..");
const manifest = (location: string) =>
	JSON.parse(readFileSync(join(REPO, location, "package.json"), "utf8")) as {
		exports?: Record<string, unknown>;
	};

test("every package export has an API page or a recorded reason", () => {
	expect(checkEntryPointList(manifest)).toEqual([]);
	const modules = ENTRY_POINTS.map((entry) => entry.module);
	for (const module of [
		"@rolebook/core/middleware/express",
		"@rolebook/core/middleware/fastify",
		"@rolebook/sharing/checkpoints",
	])
		expect(modules).toContain(module);
});

test("a new export without an API page, or a stale entry, is reported", () => {
	const withExtra = (location: string) => {
		const real = manifest(location);
		if (location !== "packages/client") return real;
		return { exports: { ...real.exports, "./react": {} } };
	};
	expect(checkEntryPointList(withExtra)).toEqual([
		"@rolebook/client/react is exported by its package.json but missing from ENTRY_POINTS in scripts/docs/check-snippets.ts",
	]);
	const withoutHono = (location: string) => {
		const real = manifest(location);
		if (location !== ".") return real;
		const { "./middleware/hono": _hono, ...rest } = real.exports ?? {};
		return { exports: rest };
	};
	expect(checkEntryPointList(withoutHono)).toEqual([
		"scripts/docs/check-snippets.ts lists @rolebook/core/middleware/hono, which no package.json exports",
	]);
});
