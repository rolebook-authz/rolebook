import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..");

/** Every import specifier a built module names (static, dynamic and re-export). */
function specifiers(source: string): string[] {
	const found = new Set<string>();
	for (const pattern of [
		/\bfrom\s*["']([^"']+)["']/g,
		/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
		/\bimport\s*["']([^"']+)["']/g,
		/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
	])
		for (const match of source.matchAll(pattern)) if (match[1]) found.add(match[1]);
	return [...found];
}

function sources(directory: string): string[] {
	return readdirSync(directory, { recursive: true, encoding: "utf8" })
		.filter((file) => file.endsWith(".js"))
		.map((file) => join(directory, file));
}

const FORBIDDEN =
	/^(node:|pg$|pg\/|kysely|better-auth$|better-auth\/(api|db|plugins|adapters|minimal)|@rolebook\/(server|sharing|sharing-postgres|sharing-sqlite|sharing-better-auth|teams|http)(\/|$)|bun:|fs$|path$|crypto$)/;

describe("V6: browser entries import no server module", () => {
	test("the forbidden-import rule catches server modules (negative control)", () => {
		for (const specifier of [
			"node:crypto",
			"pg",
			"@rolebook/server/core",
			"@rolebook/sharing",
			"@rolebook/sharing-postgres",
			"better-auth/api",
			"better-auth",
			"bun:sqlite",
		])
			expect(FORBIDDEN.test(specifier)).toBe(true);
		for (const specifier of [
			"@rolebook/client",
			"@rolebook/react",
			"react",
			"react/jsx-runtime",
			"nanostores",
		])
			expect(FORBIDDEN.test(specifier)).toBe(false);
	});

	for (const entry of ["client", "react"]) {
		test(`dist/${entry} imports only browser-safe modules`, () => {
			const files = sources(join(root, "dist", entry));
			expect(files.length).toBeGreaterThan(0);
			for (const file of files) {
				for (const specifier of specifiers(readFileSync(file, "utf8"))) {
					if (specifier.startsWith(".")) {
						// Relative imports stay inside the browser entries.
						const target = relative(join(root, "dist"), join(file, "..", specifier));
						expect(target.startsWith("client/") || target.startsWith("react/")).toBe(true);
						continue;
					}
					expect({
						file: relative(root, file),
						specifier,
						forbidden: FORBIDDEN.test(specifier),
					}).toEqual({
						file: relative(root, file),
						specifier,
						forbidden: false,
					});
				}
			}
		});
	}

	test("the dialect entries are server-only and outside the browser entries", () => {
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			exports: Record<string, Record<string, string>>;
		};
		expect(Object.keys(manifest.exports)).toEqual([
			".",
			"./core",
			"./postgres",
			"./sqlite",
			"./drizzle",
			"./prisma",
			"./client",
			"./react",
		]);
		for (const entry of ["postgres", "sqlite"]) {
			// Plain server conditions only (no browser condition), and a module outside client/ and react/.
			expect(manifest.exports[`./${entry}`]).toEqual({
				types: `./dist/${entry}.d.ts`,
				import: `./dist/${entry}.js`,
			});
			const imported = specifiers(readFileSync(join(root, "dist", `${entry}.js`), "utf8"));
			expect(imported).toContain("./factory.js");
		}
		// No browser module names a dialect entry.
		for (const file of [
			...sources(join(root, "dist", "client")),
			...sources(join(root, "dist", "react")),
		])
			for (const specifier of specifiers(readFileSync(file, "utf8")))
				expect(/(^|\/)(postgres|sqlite|drizzle|prisma)(\.js)?$/.test(specifier)).toBe(false);
	});

	test("the Drizzle entry is server-only, and drizzle-orm is imported by it alone", () => {
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			exports: Record<string, Record<string, string>>;
		};
		expect(manifest.exports["./drizzle"]).toEqual({
			types: "./dist/drizzle.d.ts",
			import: "./dist/drizzle.js",
		});
		const imported = specifiers(readFileSync(join(root, "dist", "drizzle.js"), "utf8"));
		expect(imported).toContain("better-auth/adapters/drizzle");
		expect(imported).toContain("./drizzle-binding.js");
		// drizzle-orm is an optional peer: no module but the Drizzle entry may name it.
		for (const file of sources(join(root, "dist"))) {
			if (relative(join(root, "dist"), file) === "drizzle.js") continue;
			for (const specifier of specifiers(readFileSync(file, "utf8")))
				expect({
					file: relative(root, file),
					drizzle: /^drizzle-orm(\/|$)/.test(specifier),
				}).toEqual({ file: relative(root, file), drizzle: false });
		}
	});

	test("the Prisma entry is server-only, and no module imports a Prisma package", () => {
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			exports: Record<string, Record<string, string>>;
			peerDependenciesMeta: Record<string, { optional?: boolean }>;
		};
		expect(manifest.exports["./prisma"]).toEqual({
			types: "./dist/prisma.d.ts",
			import: "./dist/prisma.js",
		});
		expect(manifest.peerDependenciesMeta["@prisma/client"]).toEqual({ optional: true });
		expect(manifest.peerDependenciesMeta["@prisma/adapter-pg"]).toEqual({ optional: true });
		const imported = specifiers(readFileSync(join(root, "dist", "prisma.js"), "utf8"));
		expect(imported).toContain("better-auth/adapters/prisma");
		expect(imported).toContain("./orm-binding.js");
		// The binding reads the application's client; it never loads @prisma/client. Only the Prisma
		// entry loads @prisma/adapter-pg, lazily (a dynamic import, and its CommonJS build through
		// createRequire, when a kit is built), to check the client's driver adapter is its PrismaPg.
		const source = readFileSync(join(root, "dist", "prisma.js"), "utf8");
		expect(source).toContain('await import("@prisma/adapter-pg")');
		expect(source).toContain('require("@prisma/adapter-pg")');
		expect(source).not.toMatch(/\bfrom\s*["']@prisma\//);
		for (const file of sources(join(root, "dist")))
			for (const specifier of specifiers(readFileSync(file, "utf8")))
				expect({
					file: relative(root, file),
					prisma:
						specifier.startsWith("@prisma/") &&
						!(
							relative(join(root, "dist"), file) === "prisma.js" &&
							specifier === "@prisma/adapter-pg"
						),
				}).toEqual({ file: relative(root, file), prisma: false });
		// Only the Prisma entry names Better Auth's Prisma adapter.
		for (const file of sources(join(root, "dist"))) {
			if (relative(join(root, "dist"), file) === "prisma.js") continue;
			for (const specifier of specifiers(readFileSync(file, "utf8")))
				expect({
					file: relative(root, file),
					adapter: specifier === "better-auth/adapters/prisma",
				}).toEqual({ file: relative(root, file), adapter: false });
		}
	});

	test("the browser bundles build for the browser target without Node built-ins", async () => {
		for (const entry of ["src/client/index.ts", "src/react/index.ts"]) {
			const result = await Bun.build({
				entrypoints: [join(root, entry)],
				target: "browser",
				external: ["react", "react-dom", "react/jsx-runtime"],
			});
			expect(result.success).toBe(true);
			const output = result.outputs[0];
			expect(output).toBeDefined();
			const text = (await output?.text()) ?? "";
			expect(text).not.toMatch(/["']node:/);
			expect(text).not.toContain("createAuthEndpoint");
			expect(text).not.toContain("createSharingCore");
			expect(text).not.toContain("pg-executor");
		}
	});
});

describe("the Core binding entry has a Sharing-free runtime import graph", () => {
	/** Every module `dist/<entry>` loads at run time: relative files followed, packages listed. */
	function graph(entry: string): { readonly files: string[]; readonly packages: string[] } {
		const files: string[] = [];
		const packages = new Set<string>();
		const pending = [join(root, "dist", entry)];
		while (pending.length > 0) {
			const file = pending.pop() as string;
			if (files.includes(file)) continue;
			files.push(file);
			for (const specifier of specifiers(readFileSync(file, "utf8"))) {
				if (specifier.startsWith(".")) pending.push(join(file, "..", specifier));
				else packages.add(specifier);
			}
		}
		return { files, packages: [...packages] };
	}

	test("the walker follows relative imports and lists packages (positive control)", () => {
		const entry = graph("index.js");
		expect(entry.files.length).toBeGreaterThan(1);
		expect(entry.packages.some((specifier) => specifier.startsWith("@rolebook/sharing"))).toBe(
			true,
		);
	});

	test("dist/core.js imports no @rolebook module and no other file", () => {
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			exports: Record<string, Record<string, string>>;
			peerDependenciesMeta: Record<string, { readonly optional?: boolean }>;
		};
		expect(manifest.exports["./core"]).toEqual({
			types: "./dist/core.d.ts",
			import: "./dist/core.js",
		});
		expect(manifest.peerDependenciesMeta["@rolebook/sharing"]).toEqual({ optional: true });
		const core = graph("core.js");
		expect(core.files.map((file) => relative(root, file))).toEqual([join("dist", "core.js")]);
		expect(core.packages).toEqual([]);
		// Only type-only Rolebook imports in the source, so nothing survives compilation.
		const source = readFileSync(join(root, "src", "core.ts"), "utf8");
		for (const specifier of specifiers(source)) expect(specifier).toBe("@rolebook/core");
		expect(source).toMatch(/^import type \{[^}]+\} from "@rolebook\/core";$/m);
	});
});
