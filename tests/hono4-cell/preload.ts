/**
 * The Hono 4 cell: alias `hono` and every entry point it exports to the locked `hono-v4` package,
 * the oldest Hono that Rolebook supports, before any test module loads. The entry points come from
 * that package's own `exports` map. A tsconfig `paths` alias would not follow the map, and a subpath
 * such as `hono/http-exception` would silently load Hono 5.
 */
import { mock } from "bun:test";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

const FLOOR = "4.12.34";
const manifestPath = Bun.resolveSync("hono-v4/package.json", import.meta.dir);
const manifest = (await Bun.file(manifestPath).json()) as {
	version: string;
	exports: Record<string, { import?: string }>;
};
if (manifest.version !== FLOOR)
	throw new Error(`hono-v4 is hono@${manifest.version}; the Hono 4 cell needs ${FLOOR}`);

/** The subpaths behind one key of the `exports` map. A key such as `./utils/*` covers many files. */
function subpaths(key: string): string[] {
	if (!key.includes("*")) return [key];
	const target = manifest.exports[key]?.import;
	const [directory, extension, ...rest] = target?.split("*") ?? [];
	if (!directory || extension === undefined || rest.length > 0)
		throw new Error(`Cannot expand the hono-v4 export ${key}`);
	const files = readdirSync(join(dirname(manifestPath), directory), { recursive: true });
	return files
		.map((file) => String(file).replaceAll("\\", "/"))
		.filter((file) => file.endsWith(extension))
		.map((file) => key.replace("*", file.slice(0, -extension.length)));
}

const entries = new Set(["./package.json", ...Object.keys(manifest.exports).flatMap(subpaths)]);
for (const entry of entries) {
	const suffix = entry.slice(1);
	// `import()`, not `require()`: the latter loads Hono 4's separate CommonJS build.
	mock.module(`hono${suffix}`, () => import(`hono-v4${suffix}`));
}
