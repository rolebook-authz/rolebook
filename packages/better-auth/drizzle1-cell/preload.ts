/**
 * The Drizzle 1.0 cell: alias `drizzle-orm` and every entry point it exports to the locked
 * `drizzle-orm-v1` package before any test module loads, so the binding, Better Auth's Drizzle
 * adapter and the tests all run on drizzle-orm 1.0. An entry point that only the installed 0.45
 * exports has no 1.0 counterpart, so importing it fails here, as it does on 1.0.
 */
import { mock } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const VERSION = "1.0.0-rc.6";
const WILDCARD = '{"types":"./*.d.ts","default":"./*.js"}';

type Manifest = { version: string; exports: Record<string, unknown> };

async function installed(name: string): Promise<{ root: string; manifest: Manifest }> {
	const path = Bun.resolveSync(`${name}/package.json`, import.meta.dir);
	return { root: dirname(path), manifest: (await Bun.file(path).json()) as Manifest };
}

const v1 = await installed("drizzle-orm-v1");
if (v1.manifest.version !== VERSION)
	throw new Error(
		`drizzle-orm-v1 is drizzle-orm@${v1.manifest.version}; this cell needs ${VERSION}`,
	);
if (JSON.stringify(v1.manifest.exports["./*"]) !== WILDCARD)
	throw new Error("drizzle-orm-v1 exports its modules in another way; update this preload");

/** Whether drizzle-orm 1.0 exports `entry`, by name or through its `./*` pattern. */
const exported = (entry: string) =>
	Object.hasOwn(v1.manifest.exports, entry) || existsSync(join(v1.root, `${entry}.js`));

// The 0.45 manifest names every entry point, so it lists all that 0.45 code can import.
for (const entry of Object.keys((await installed("drizzle-orm")).manifest.exports)) {
	const suffix = entry.slice(1);
	// Async on purpose: after a factory throws synchronously, Bun 1.4.3 resolves every later import
	// of the specifier to an empty module. A rejected promise fails each import.
	mock.module(`drizzle-orm${suffix}`, async () => {
		if (suffix === "" || exported(entry)) return import(`drizzle-orm-v1${suffix}`);
		throw new Error(`drizzle-orm${suffix} is absent from drizzle-orm@${VERSION}`);
	});
}
