import { describe, expect, test } from "bun:test";
import type { PlannedRelease } from "../.github/scripts/release-plan";
import { releasePlanSummary, SUMMARY_MAX_BYTES } from "../.github/scripts/release-plan-summary";

const release = (name: string, more: Partial<PlannedRelease> = {}): PlannedRelease => ({
	name,
	directory: `packages/${name}`,
	type: "patch",
	oldVersion: "1.0.0",
	newVersion: "1.0.1",
	explicit: true,
	initial: false,
	changesetIds: ["note"],
	peerUpdates: {},
	...more,
});
const pkg = (name: string, manifest: Record<string, unknown> = {}) => ({
	name,
	manifest: { name, version: "1.0.0", ...manifest },
});
const rows = (summary: string) => summary.split("\n").filter((line) => line.startsWith("| `"));

describe("release plan summary", () => {
	test("shows versions, bumps, reasons and the ranges the release publishes", () => {
		const summary = releasePlanSummary(
			{
				releases: [
					release("@rolebook/core", {
						type: "major",
						newVersion: "2.0.0",
						changesetIds: ["a", "b"],
					}),
					release("@rolebook/http", { type: "minor", newVersion: "1.1.0" }),
					release("@rolebook/server", {
						type: "major",
						newVersion: "2.0.0",
						peerUpdates: { "@rolebook/core": "^2.0.0" },
					}),
					release("@rolebook/client", { explicit: false, changesetIds: [] }),
					release("@rolebook/ai", { type: "none", newVersion: "1.0.0", initial: true }),
				],
			},
			[
				pkg("@rolebook/core"),
				pkg("@rolebook/http"),
				pkg("@rolebook/server", {
					dependencies: { "@rolebook/http": "workspace:*", hono: "^4.0.0" },
					// An external peer can share a name with an inherited property of peerUpdates.
					peerDependencies: { "@rolebook/core": "^1.0.0", constructor: "^1.0.0" },
					devDependencies: { "@rolebook/client": "workspace:*" },
				}),
				pkg("@rolebook/client", { dependencies: { "@rolebook/http": "workspace:^" } }),
				pkg("@rolebook/ai", { peerDependencies: { "@rolebook/http": "^1.0.0" } }),
			],
		);
		expect(rows(summary)).toEqual([
			"| `@rolebook/core` | `1.0.0` | `2.0.0` | major | explicit, 2 changesets | none |",
			"| `@rolebook/http` | `1.0.0` | `1.1.0` | minor | explicit, 1 changeset | none |",
			"| `@rolebook/server` | `1.0.0` | `2.0.0` | major | explicit, 1 changeset | dependency `@rolebook/http` `1.0.0` → `1.1.0`<br>peer `@rolebook/core` `^1.0.0` → `^2.0.0` |",
			"| `@rolebook/client` | `1.0.0` | `1.0.1` | patch | derived from a dependency | dependency `@rolebook/http` `^1.0.0` → `^1.1.0` |",
			"| `@rolebook/ai` | unpublished | `1.0.0` | initial publication | explicit, 1 changeset | none |",
		]);
		expect(summary).not.toContain("Deferred");
	});

	test("expands only the three workspace shorthand ranges", () => {
		const summary = releasePlanSummary(
			{ releases: ["app", "exact", "minor", "patch", "other"].map((name) => release(name)) },
			[
				pkg("app", {
					dependencies: {
						exact: "workspace:*",
						minor: "workspace:^",
						patch: "workspace:~",
						other: "workspace:**",
					},
				}),
			],
		);
		expect(rows(summary)[0]).toBe(
			"| `app` | `1.0.0` | `1.0.1` | patch | explicit, 1 changeset | dependency `exact` `1.0.0` → `1.0.1`<br>dependency `minor` `^1.0.0` → `^1.0.1`<br>dependency `patch` `~1.0.0` → `~1.0.1` |",
		);
	});

	test("says when nothing is pending and when preparation is deferred", () => {
		expect(releasePlanSummary({ releases: [] }, [])).toEndWith(
			"\nNo package release is pending.\n",
		);
		const refused = `database: defer: wait\n\n${"more\n".repeat(30)}`;
		const summary = releasePlanSummary({ releases: [release("@rolebook/core")], refused }, []);
		expect(summary).toContain("**Deferred:**");
		expect(summary).toContain("\n- `database: defer: wait`\n- `more`\n");
		expect(summary).toContain("\n- 11 more lines\n");
		expect(rows(summary)).toHaveLength(1);
	});

	test("shows text from a pull request as plain text", () => {
		const hostile =
			"x` | <img src=x> **b** [l](https://example.com) @octocat\n\n# Heading\u202e\u200b\u001b[31m\\|[link](https://example.com)";
		const summary = releasePlanSummary(
			{ releases: [release(hostile, { newVersion: hostile })], refused: hostile },
			[pkg(hostile, { peerDependencies: { [hostile]: "`" } })],
		);
		const lines = summary.split("\n");
		expect(lines.filter((line) => line.startsWith("#"))).toEqual(["## Pending package releases"]);
		for (const hidden of ["\u202e", "\u200b", "\u001b"]) expect(summary).not.toContain(hidden);
		// Outside the code spans, only the summary's own words remain.
		const [table = ""] = rows(summary);
		expect(table.replace(/`[^`]*`/g, "CODE")).toBe(
			"| CODE | CODE | CODE | patch | explicit, 1 changeset | none |",
		);
		// Every pipe inside a cell is escaped, so the row keeps its six cells.
		expect(table.replaceAll("\\\\", "").split(/(?<!\\)\|/)).toHaveLength(8);
		expect(lines.filter((line) => line.startsWith("- "))[0]).toMatch(/^- `[^`]+`$/);
	});

	test("stays far below the size GitHub accepts and says what it leaves out", () => {
		const wide = Object.fromEntries(
			Array.from({ length: 50 }, (_, index) => [`@rolebook/${"é".repeat(300)}${index}`, "^1.0.0"]),
		);
		const releases = Array.from({ length: 500 }, (_, index) =>
			release(`@rolebook/p${index}`, {
				peerUpdates: Object.fromEntries(Object.keys(wide).map((name) => [name, "^2.0.0"])),
			}),
		);
		const summary = releasePlanSummary(
			{ releases, refused: Array.from({ length: 500 }, () => "é".repeat(5_000)).join("\n") },
			releases.map(({ name }) => pkg(name, { peerDependencies: wide })),
		);
		expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
		const shown = rows(summary);
		expect(shown.length).toBeGreaterThan(0);
		expect(shown[0]).toContain("<br>30 more changes |");
		expect(summary).toEndWith(
			`\n${releases.length - shown.length} more packages do not fit in this summary.\n`,
		);
	});
});
