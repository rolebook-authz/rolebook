import { expect, test } from "bun:test";
import { is, Table } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgTable } from "drizzle-orm/pg-core";
import { npmVersion } from "drizzle-orm/version";

test("this run loads the locked Drizzle 1.0 for the package root and its subpaths", async () => {
	expect(npmVersion).toBe("1.0.0-rc.6" as typeof npmVersion);
	const v1 = await import("drizzle-orm-v1");
	expect(is).toBe(v1.is as unknown as typeof is);
	expect(Table).toBe(v1.Table as unknown as typeof Table);
	expect(PgTable).toBe(
		(await import("drizzle-orm-v1/pg-core")).PgTable as unknown as typeof PgTable,
	);
	expect(drizzle).toBe(
		(await import("drizzle-orm-v1/node-postgres")).drizzle as unknown as typeof drizzle,
	);
});

test("Better Auth's Drizzle adapter and the binding load the same Drizzle 1.0", async () => {
	const adapter = Bun.resolveSync(
		"@better-auth/drizzle-adapter",
		Bun.resolveSync("better-auth/adapters/drizzle", import.meta.dir),
	);
	// The adapter resolves the file the alias replaced, so its import is Drizzle 1.0 as well.
	expect(Bun.resolveSync("drizzle-orm", adapter)).toBe(
		Bun.resolveSync("drizzle-orm", import.meta.dir),
	);
	expect((await import(Bun.resolveSync("drizzle-orm", adapter))).is).toBe(is);
});

test("drizzle-orm/cache/core, which only 0.45 exports, fails on every import", async () => {
	const absent = "drizzle-orm/cache/core is absent from drizzle-orm@1.0.0-rc.6";
	const specifier: string = "drizzle-orm/cache/core";
	for (const attempt of [1, 2])
		await expect(import(specifier), `import ${attempt}`).rejects.toThrow(absent);
});
