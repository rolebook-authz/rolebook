import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name)
	.sort();

/** The keys a bunfig.toml sets at top level, before its first table header. */
function topLevelKeys(source: string): ReadonlyMap<string, string> {
	const keys = new Map<string, string>();
	for (const line of source.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("[")) break;
		const match = /^([A-Za-z_][\w-]*)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(trimmed);
		if (match?.[1] && match[2]) keys.set(match[1], match[2]);
	}
	return keys;
}

describe("workspace Bun configuration", () => {
	test("finds the first-party workspaces", () => {
		expect(packages).toEqual(expect.arrayContaining(["sharing", "sharing-sqlite", "teams"]));
	});

	// Bun loads .env files from the directory it runs in, so every workspace must opt out itself;
	// the root bunfig.toml does not apply to `bun run --cwd packages/<name>`.
	test.each(["", "skills", ...packages.map((name) => join("packages", name))])(
		"%s sets env = false at top level",
		(directory) => {
			const file = join(root, directory, "bunfig.toml");
			expect(existsSync(file)).toBe(true);
			expect(topLevelKeys(readFileSync(file, "utf8")).get("env")).toBe("false");
		},
	);
});
