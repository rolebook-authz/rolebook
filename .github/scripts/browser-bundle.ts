import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const forbidden = [
	'from "node:',
	'from "bun:',
	'require("node:',
	'require("bun:',
	"@rolebook/server",
	"@rolebook/sharing-postgres",
	"@rolebook/sharing-sqlite",
	"bun:sqlite",
	"better-auth",
	"@clerk/",
	"@workos-inc/",
];

/** Imports of node: and bun: in this file and the relative files it reaches. */
export function runtimeBuiltins(entry: string): string[] {
	const found = new Set<string>();
	const seen = new Set<string>();
	const visit = (file: string) => {
		const candidate = existsSync(file) ? file : existsSync(`${file}.js`) ? `${file}.js` : "";
		if (candidate === "" || seen.has(candidate)) return;
		seen.add(candidate);
		const text = readFileSync(candidate, "utf8");
		for (const match of text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
			const specifier = match[1] ?? "";
			if (specifier.startsWith("node:") || specifier.startsWith("bun:")) found.add(specifier);
			else if (specifier.startsWith(".")) visit(join(dirname(candidate), specifier));
		}
	};
	visit(entry);
	return [...found];
}

/** Bundles one packed entry for a browser and rejects server, database, and runtime builtins. */
export async function bundleForBrowser(
	entry: string,
	extraForbidden: readonly string[] = [],
): Promise<string> {
	const outdir = join(
		tmpdir(),
		`rolebook-browser-${process.pid}-${Math.random().toString(16).slice(2)}`,
	);
	const builtins = runtimeBuiltins(entry);
	if (builtins.length > 0) {
		throw new Error(`browser bundle contains ${builtins.join(", ")}`);
	}
	mkdirSync(outdir, { recursive: true });
	try {
		let result: Awaited<ReturnType<typeof Bun.build>>;
		try {
			result = await Bun.build({
				entrypoints: [entry],
				target: "browser",
				format: "esm",
				packages: "bundle",
				minify: false,
				outdir,
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`browser bundle failed for ${entry}\n${message}`);
		}
		const output = result.outputs.map((item) => readFileSync(item.path, "utf8")).join("\n");
		assertBrowserSafe(output, extraForbidden);
		return output;
	} finally {
		rmSync(outdir, { recursive: true, force: true });
	}
}

export function assertBrowserSafe(source: string, extraForbidden: readonly string[] = []): void {
	const hits = [...forbidden, ...extraForbidden].filter((needle) => source.includes(needle));
	if (hits.length > 0) {
		throw new Error(`browser bundle contains ${hits.join(", ")}`);
	}
}
