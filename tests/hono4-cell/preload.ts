/**
 * The Hono 4 cell: alias `hono` and every entry point it exports to the locked `hono-v4` package,
 * the oldest Hono that Rolebook supports, before any test module loads. The entry points come from
 * that package's own `exports` map. A tsconfig `paths` alias would not follow the map, and a subpath
 * such as `hono/http-exception` would silently load Hono 5. An entry point that only the installed
 * Hono 5 exports has no Hono 4 counterpart, so importing it fails here, as it does on Hono 4.
 */
import { mock } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const FLOOR = "4.12.34";

type Manifest = {
	version: string;
	exports: Record<string, string | { import?: string; default?: string }>;
};

/** Every entry point behind an `exports` map. A key such as `./utils/*` covers many files. */
function expandExports(manifestPath: string, manifest: Manifest): string[] {
	return Object.entries(manifest.exports).flatMap(([key, entry]) => {
		if (!key.includes("*")) return [key];
		// Hono 4 names its ES module target `import`; Hono 5 names it `default`.
		const target = typeof entry === "string" ? entry : (entry?.import ?? entry?.default);
		const [keyPrefix, keySuffix, ...extraKeyParts] = key.split("*");
		const [directory, extension, ...extraTargetParts] = target?.split("*") ?? [];
		if (
			keyPrefix === undefined ||
			keySuffix === undefined ||
			extraKeyParts.length > 0 ||
			!directory ||
			extension === undefined ||
			extraTargetParts.length > 0
		)
			throw new Error(`Cannot expand the export ${key} of ${manifestPath}`);
		return readdirSync(join(dirname(manifestPath), directory), { recursive: true })
			.map((file) => String(file).replaceAll("\\", "/"))
			.filter((file) => file.endsWith(extension))
			.map((file) => {
				const stem = file.slice(0, file.length - extension.length);
				return `${keyPrefix}${stem}${keySuffix}`;
			});
	});
}

const floorPath = Bun.resolveSync("hono-v4/package.json", import.meta.dir);
const floor = (await Bun.file(floorPath).json()) as Manifest;
if (floor.version !== FLOOR)
	throw new Error(`hono-v4 is hono@${floor.version}; the Hono 4 cell needs ${FLOOR}`);
const currentPath = Bun.resolveSync("hono/package.json", import.meta.dir);
const current = (await Bun.file(currentPath).json()) as Manifest;

const entries = new Set(["./package.json", ...expandExports(floorPath, floor)]);
for (const entry of entries) {
	const suffix = entry.slice(1);
	// `import()`, not `require()`: the latter loads Hono 4's separate CommonJS build.
	mock.module(`hono${suffix}`, () => import(`hono-v4${suffix}`));
}
for (const entry of expandExports(currentPath, current)) {
	if (entries.has(entry)) continue;
	const specifier = `hono${entry.slice(1)}`;
	// Async on purpose: after a factory throws synchronously, Bun 1.4.3 resolves every later import
	// of the specifier to an empty module. A rejected promise fails each import.
	mock.module(specifier, async () => {
		throw new Error(`${specifier} is absent from hono@${FLOOR}`);
	});
}
