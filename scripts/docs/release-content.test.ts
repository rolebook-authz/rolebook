import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import inventory from "../../.github/ci/release-inventory.json";
import manifest from "../../skills/manifest.json";
import {
	guideProblems,
	installationProblems,
	liveProblems,
	pluginProblems,
	pluginPaths,
	skillsProblems,
	sourceProblems,
} from "./release-content";

test("the release inventory, installation docs and generated skill guides agree", () => {
	expect(sourceProblems()).toEqual([]);
});

test("reject stale, missing, repeated and unexpected rows without confusing peers for versions", () => {
	const releases = [{ name: "@rolebook/core", latestPublished: "1.1.0" }];
	const row = "| `@rolebook/core` | 1.1.0 | `^1.0.0` |";
	expect(installationProblems(row, releases)).toEqual([]);
	expect(installationProblems(row.replace("1.1.0", "1.0.0"), releases)).toHaveLength(1);
	expect(installationProblems("", releases)).toHaveLength(1);
	expect(installationProblems(`${row}\n${row}`, releases)).toHaveLength(1);
	expect(installationProblems(row, [])).toHaveLength(1);
	expect(installationProblems(row, [...releases, ...releases])).toHaveLength(1);
});

test("stale plugin versions, homepages and missing guides are reported", () => {
	expect(pluginProblems({ ...manifest.bundle, version: "0.0.1", homepage: "/" })).toHaveLength(2);
	expect(guideProblems("")).toContain("Missing Better Auth entry: @rolebook/better-auth/core");
	expect(skillsProblems("")).toHaveLength(2 + Object.keys(manifest.skills).length);
});

test("live verification exercises every public source and reports independent failures", async () => {
	const docs = (file: string) =>
		readFileSync(join(import.meta.dir, "../../docs/site", file), "utf8");
	const pages = `${docs("installation.mdx")}\n${docs("agents/skills/index.mdx")}\n${docs("better-auth.mdx")}`;
	const read = async (url: string) => {
		if (url.endsWith("plugin.json")) return JSON.stringify(manifest.bundle);
		if (url.endsWith("/latest")) {
			expect(new URL(url).pathname.split("/")).toHaveLength(3);
			const pkg = inventory.packages.find(({ name }) =>
				decodeURIComponent(url).endsWith(`/${name}/latest`),
			);
			return JSON.stringify({ name: pkg?.name, version: pkg?.latestPublished });
		}
		return url.endsWith(".md") || url.endsWith(".txt") ? pages : "<h1>Rolebook</h1>";
	};
	const paths = [".plugin/plugin.json", ".other/plugin.json"];
	expect(() => pluginPaths(import.meta.dir)).toThrow(/No plugin manifests/);
	expect(await liveProblems(paths, read)).toEqual([]);
	const errors = await liveProblems(paths, async (url) => {
		if (url.endsWith("/.other/plugin.json")) return "{}";
		if (url.endsWith("/agents")) throw new Error("HTTP 404");
		if (url.endsWith("llms-full.txt")) return "";
		if (url.endsWith("core/latest")) return "{}";
		if (url.endsWith("/docs/better-auth")) return "";
		return read(url);
	});
	for (const text of [
		"HTTP 404",
		".other/plugin.json",
		"llms-full.txt",
		"core/latest",
		"Missing page heading",
	])
		expect(errors.some((error) => error.includes(text))).toBe(true);
});
