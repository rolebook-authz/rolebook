import { expect, test } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import inventory from "../../.github/ci/release-inventory.json";
import manifest from "../../skills/manifest.json";
import { indexPage, skillPage } from "./generate-skill-pages";
import { readmeProblems } from "./readme";
import {
	guideProblems,
	installationProblems,
	installPinProblems,
	liveProblems,
	mcpListingProblems,
	pluginProblems,
	pluginPaths,
	skillsProblems,
	sourceProblems,
	sqliteProblems,
} from "./release-content";

test("the release inventory, installation docs and generated skill guides agree", () => {
	expect(sourceProblems()).toEqual([]);
});

test("the package guide links each package in the inventory exactly once in its tables", () => {
	const guide = readFileSync(join(import.meta.dir, "../../docs/site/packages.mdx"), "utf8");
	const rows = guide.matchAll(/^\| \[`(@rolebook\/[\w-]+)`\]\(\/docs\/[^)]+\) \|/gm);
	const names = Array.from(rows, ([, name]) => name);
	expect(names.sort()).toEqual(inventory.packages.map(({ name }) => name).sort());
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

test("reject install commands that do not pin the published major alone", () => {
	const releases = [
		{ name: "@rolebook/core", latestPublished: "1.3.1" },
		{ name: "@rolebook/teams", latestPublished: null },
	];
	const check = (spec: string) =>
		installPinProblems(
			`npm install @rolebook/core@${spec} pg@8\nAdd \`@rolebook/core@1\`.`,
			releases,
		);
	expect(check("1")).toEqual([]);
	// A release record moves only bare majors, so another range would go stale after publication.
	for (const spec of ["1.3", "1.3.1", "^1.3.1", "^1", "1.x", ">=1.2.0", "1.2.0", "2", "next"])
		expect(check(spec)).toEqual([
			`@rolebook/core@${spec} does not pin the major of the published 1.3.1`,
		]);
	expect(installPinProblems("`@rolebook/core` and `@rolebook/core/sub`", releases)).toEqual([]);
	for (const name of ["teams", "missing"])
		expect(installPinProblems(`\`@rolebook/${name}@1\``, releases)).toEqual([
			`@rolebook/${name}@1 is not a published package`,
		]);
});

test("the MCP listing names the published CLI version in both places", () => {
	const releases = [{ name: "@rolebook/cli", latestPublished: "1.3.1" }];
	const listing = (version: string, entry: string, identifier = "@rolebook/cli") => ({
		version,
		packages: [{ identifier, version: entry }],
	});
	expect(mcpListingProblems(listing("1.3.1", "1.3.1"), releases)).toEqual([]);
	expect(mcpListingProblems(listing("1.2.0", "1.3.1"), releases)).toHaveLength(1);
	expect(mcpListingProblems(listing("1.3.1", "1.2.0"), releases)).toHaveLength(1);
	expect(mcpListingProblems(listing("1.2.0", "1.2.0"), releases)).toHaveLength(2);
	expect(mcpListingProblems(listing("1.3.1", "1.3.1", "other"), releases)).toHaveLength(1);
	expect(mcpListingProblems(listing("1.3.1", "1.3.1"), [])).toHaveLength(1);
});

test("stale plugin versions, homepages and missing guides are reported", () => {
	expect(pluginProblems({ ...manifest.bundle, version: "0.0.1", homepage: "/" })).toHaveLength(2);
	expect(guideProblems("")).toContain("Missing Better Auth entry: @rolebook/better-auth/core");
	expect(skillsProblems("")).toHaveLength(2 + Object.keys(manifest.skills).length);
});

function html(url: string, heading: string, content: string) {
	return `<html><head><link href="${url}" rel="canonical"></head>
		<body><main><h1 class="title">${heading}</h1><p>${content}</p></main></body></html>`;
}

function publicSite() {
	const docs = (file: string) =>
		readFileSync(join(import.meta.dir, "../../docs/site", file), "utf8");
	const pages = `${docs("installation.mdx")}\n${docs("agents/skills/index.mdx")}\n${docs("better-auth.mdx")}`;
	const render = (url: string) => {
		if (url.endsWith("plugin.json")) return JSON.stringify(manifest.bundle);
		if (url.endsWith("/latest")) {
			expect(new URL(url).pathname.split("/")).toHaveLength(3);
			const pkg = inventory.packages.find(({ name }) =>
				decodeURIComponent(url).endsWith(`/${name}/latest`),
			);
			return JSON.stringify({ name: pkg?.name, version: pkg?.latestPublished });
		}
		if (url.endsWith(".md") || url.endsWith(".txt")) return pages;
		const path = new URL(url).pathname;
		if (path === "/")
			return html(
				url,
				"<span>Your app&#39;s permissions,</span> Allow Wisely.",
				"Login tells you who someone is. Rolebook decides what they can do.",
			);
		if (path === "/agents")
			return html(
				url,
				"Set up Rolebook with your coding agent",
				"npx plugins add rolebook-authz/rolebook-skills",
			);
		if (path === "/docs/installation")
			return html(url, "Installation", "<code>@rolebook/core</code>");
		if (path === "/docs/better-auth")
			return html(url, "Better Auth plugin", "@rolebook/better-auth/core");
		if (path === "/docs/agents/skills")
			return html(url, "Skills", "rolebook-authz/rolebook-skills");
		for (const [name, skill] of Object.entries(manifest.skills)) {
			if (path === `/docs/agents/skills/${name}`)
				return html(url, skill.title, `The ${name} agent skill.`);
		}
		throw new Error(`Unexpected fixture URL ${url}`);
	};
	return async (url: string) => ({ url, body: render(url) });
}

test("live verification exercises every public source and reports independent failures", async () => {
	const read = publicSite();
	const paths = [".plugin/plugin.json", ".other/plugin.json"];
	expect(() => pluginPaths(import.meta.dir)).toThrow(/No plugin manifests/);
	expect(await liveProblems(paths, read)).toEqual([]);
	const errors = await liveProblems(paths, async (url) => {
		if (url.endsWith("/.other/plugin.json")) return { url, body: "{}" };
		if (url.endsWith("/agents")) throw new Error("HTTP 404");
		if (url.endsWith("llms-full.txt")) return { url, body: "" };
		if (url.endsWith("core/latest")) return { url, body: "{}" };
		if (url.endsWith("/docs/better-auth")) return { url, body: "" };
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

test("a successful homepage response cannot stand in for any guide or the agents page", async () => {
	const read = publicSite();
	const home = await read("https://rolebook.dev/");
	const errors = await liveProblems([], async (url) => {
		const page = await read(url);
		return page.body.startsWith("<html>") ? { url, body: home.body } : page;
	});
	const wrong = errors.filter((error) => error.includes("Expected page heading"));
	expect(wrong).toHaveLength(4 + Object.keys(manifest.skills).length);
	expect(wrong.some((error) => error.includes("/docs/agents/skills/rolebook-setup:"))).toBe(true);
});

test("HTML checks reject stale content, incorrect canonicals and unexpected redirects independently", async () => {
	const read = publicSite();
	const errors = await liveProblems([], async (url) => {
		if (url.endsWith("/docs/installation"))
			return { url, body: html(url, "Installation", "Coming soon") };
		if (url.endsWith("/docs/better-auth"))
			return {
				url,
				body: html("https://rolebook.dev/", "Better Auth plugin", "@rolebook/better-auth/core"),
			};
		if (url.endsWith("/agents")) return read("https://rolebook.dev/");
		if (url.endsWith("/rolebook-setup"))
			return { ...(await read(url)), url: "https://example.com/docs/agents/skills/rolebook-setup" };
		return read(url);
	});
	expect(errors).toHaveLength(4);
	expect(errors).toContain(
		"https://rolebook.dev/docs/installation: Missing page content: @rolebook/core",
	);
	expect(errors).toContain(
		"https://rolebook.dev/docs/better-auth: Expected one canonical link to https://rolebook.dev/docs/better-auth",
	);
	expect(errors.filter((error) => error.includes("Unexpected redirect"))).toHaveLength(2);
});

test("the legacy agents URL can redirect to the skills index", async () => {
	const read = publicSite();
	const errors = await liveProblems([], (url) =>
		read(url.endsWith("/agents") ? "https://rolebook.dev/docs/agents/skills" : url),
	);
	expect(errors).toEqual([]);
});

test("individual skill pages show SQLite floors beside the PostgreSQL ranges", () => {
	for (const name of [
		"rolebook-add-sharing",
		"rolebook-add-screens",
		"rolebook-custom-roles",
		"rolebook-mount-api",
	] as const) {
		const page = skillPage(manifest, name, manifest.skills[name]);
		for (const provider of ["clerk", "workos"])
			expect(page).toContain(
				`\`@rolebook/sharing-${provider}\` \`>=1.1.0 <2.0.0\` with PostgreSQL, \`>=1.2.0 <2.0.0\` with SQLite`,
			);
		expect(page).not.toContain("@rolebook/cli");
	}
	const index = indexPage(manifest, Object.keys(manifest.skills));
	expect(index).toContain("`@rolebook/teams` `>=1.2.0 <2.0.0`");
	expect(index).toContain("`@rolebook/better-auth` `>=1.3.0 <2.0.0`");
});

test("the installation guide tracks the CLI SQLite minimums and skills major", () => {
	const source = readFileSync(join(import.meta.dir, "../../docs/site/installation.mdx"), "utf8");
	const row = "| 1.2.0 | `@rolebook/cli` |";
	expect(sqliteProblems(source)).toEqual([]);
	for (const replacement of ["", row.replace("1.2.0", "0.1.0"), `${row}\n${row}`]) {
		expect(sqliteProblems(source.replace(row, replacement)).join()).toContain("minimum");
	}
	expect(
		sqliteProblems(
			source.replace("`@rolebook/sharing-sqlite` 2.x", "`@rolebook/sharing-sqlite` 1.x"),
		).join(),
	).toContain("major");
});

// Parser edge cases should not dictate the layout of the published README.
const fixture = [
	"```sh",
	"npm install @rolebook/core",
	"npx @rolebook/cli init",
	"```",
	"```sh",
	"bun ci",
	"bun run build",
	"bun examples/acl.ts",
	"bun examples/http-hono.ts",
	"```",
	"```sh",
	"bun ci",
	"bun run verify:docs",
	"bun run verify:skills",
	"```",
	"## Development",
	"[Develop](#development)",
	"[CLI](docs/site/cli.mdx#sqlite-runtimes)",
	"[Guide](https://rolebook.dev/docs/getting-started)",
	"![Logo](docs/assets/rolebook-mark-on-dark.svg)",
	"`@rolebook/react/admin`",
].join("\n");

test("README validation catches broken commands, references and package exports", () => {
	const source = fixture;
	expect(readmeProblems(source)).toEqual([]);
	const mutations = [
		["npm install @rolebook/core", "npm install rolebook", "quick start"],
		["npx @rolebook/cli init", "npx @rolebook/cli install", "quick start"],
		["bun run verify:skills", "bun run verify:missing", "script"],
		["bun examples/acl.ts", "bun examples/missing.ts", "example"],
		["@rolebook/react/admin", "@rolebook/react/obsolete", "export"],
		["#development", "#old-heading", "link"],
		["docs/site/cli.mdx#sqlite-runtimes", "docs/site/cli.mdx#missing", "link"],
		["docs/assets/rolebook-mark-on-dark.svg", "docs/assets/missing.svg", "link"],
		["rolebook.dev/docs/getting-started", "rolebook.dev/docs/missing", "link"],
	] as const;
	for (const [from, to, problem] of mutations) {
		expect(source).toContain(from);
		expect(readmeProblems(source.replace(from, to)).join("\n")).toContain(problem);
	}
	expect(readmeProblems(`${source}\n@rolebook/core@0.0.1`)).toHaveLength(1);
	expect(readmeProblems(`${source}\n[skills bundle 0.0.1](skills/manifest.json)`)).toHaveLength(1);
});

test("a standalone quick start needs no contributor or compatibility sections", () => {
	expect(readmeProblems("`npm install @rolebook/core` and `npx @rolebook/cli init`")).toEqual([]);
	expect(readmeProblems(`${fixture}\nUse Bun 0.1.0, please.`)).toContain(
		"Stale README Bun version",
	);
});

test("README commands are checked independently of the shell fence spelling", () => {
	const source = fixture;
	const install = "```sh\nnpm install @rolebook/core";
	expect(source).toContain(install);
	for (const form of ["bash\nnpm install", "sh\nnpm i", "bash\nnpm   i"]) {
		expect(readmeProblems(source.replace(install, `\`\`\`${form} @rolebook/core`))).toEqual([]);
	}
	for (const [from, to] of [
		["bun ci\nbun run verify:docs", "bun cii\nbun run verify:docs"],
		["bun ci\nbun run verify:docs", "bun run verify:docs"],
		["bun run build\nbun examples/acl.ts", "bun examples/acl.ts"],
		["bun examples/acl.ts", "bun examples"],
	] as const) {
		expect(source).toContain(from);
		expect(readmeProblems(source.replace(from, to))).not.toEqual([]);
	}
});

test("README checks rendered references, published Markdown routes and full export paths", () => {
	const source = fixture;
	const check = (addition: string) => readmeProblems(`${source}\n\n${addition}\n`);
	expect(check("[More][guide]\n\n[guide]: ./missing-guide.md")).toEqual([
		"Broken README link: ./missing-guide.md",
	]);
	for (const route of [
		"playground",
		"sponsors",
		"docs",
		"docs.md",
		"docs/installation.md",
		"docs/sharing.md",
	]) {
		expect(check(`[Guide](https://rolebook.dev/${route})`)).toEqual([]);
	}
	for (const route of [
		"playground/missing",
		"sponsors/",
		"sponsors/missing",
		"sponsors?utm=1",
		"sponsors#tiers",
		"docs/index",
		"docs/sharing/index",
		"docs/index.md",
	]) {
		expect(check(`[Guide](https://rolebook.dev/${route})`)).toHaveLength(1);
	}
	expect(check("@rolebook/http/openapi.json")).toEqual([]);
	for (const gap of ["\n\n", " `init` ", "\n\n## ", "\n\n- "]) {
		expect(check(`\`@rolebook/cli\`${gap}0.0.1`)).toEqual([]);
	}
	expect(check("`@rolebook/cli` 0.0.1.5")).toEqual([]);
	for (const end of [";", "”", '"', "'", "]", "；"]) {
		expect(check(`\`@rolebook/http/openapi.json\` 0.0.1${end}`).join()).toContain("pins 0.0.1");
	}
	expect(check("`@rolebook/http/openapi.json`\n0.0.1").join()).toContain("pins 0.0.1");
	expect(check("The `@rolebook/http/openapi.json` 0.0.1 schema is available.").join()).toContain(
		"pins 0.0.1",
	);
	expect(check("Use @rolebook/cli@0.0.1! to install the compatibility tag.")).toEqual([]);
	expect(check("@rolebook/react/admin.json")).toEqual([
		"Unknown README export: @rolebook/react/admin.json",
	]);
});

test("README checks every command, rendered anchor and exact package pin", () => {
	const source = fixture;
	const check = (addition: string) => readmeProblems(`${source}\n\n${addition}\n`);
	for (const lang of ["", "sh", "zsh"]) {
		expect(check(`~~~${lang}\nbun ci\nbun examples/acl.ts\n~~~`)).toContain(
			"Build Core before running README examples",
		);
		expect(check(`~~~${lang}\nbun run check && bun run nonexistent\n~~~`).join()).toContain(
			"nonexistent",
		);
	}
	expect(check("npx @rolebook/cli@=0.0.1 init").join()).toContain("pins 0.0.1");
	expect(check("https://rolebook.dev/docs/missing-guide").join()).toContain("Broken README link");
	expect(check("~~~\n## Hidden Heading\n~~~\n\n[More](#hidden-heading)").join()).toContain(
		"Broken README link",
	);
	expect(check("## Duplicate\n\n## Duplicate\n\n[More](#duplicate-1)")).toEqual([]);
});

test("README recipes require a successful build when present", () => {
	const source = fixture;
	for (const [from, to] of [
		["bun ci\nbun run build", "bun ci || bun run build"],
		["bun ci\nbun run build", "bun ci && # Build\n&& bun run build"],
		["bun run build", "&& bun run build"],
		["bun run build", "bun ci && && bun run build"],
		["bun examples/http-hono.ts", "bun examples/http-hono.ts && # Continue"],
		["bun run build", "false && bun run build"],
		["bun run build", "# skipped && bun run build"],
		["bun ci\nbun run build", "bun ci # skipped && bun run build"],
		["bun run build", "if false\nthen\nbun run build\nfi"],
		["bun run verify:skills", "bun run verify:skills | bun run missing"],
	] as const) {
		expect(source).toContain(from);
		expect(readmeProblems(source.replace(from, to))).not.toEqual([]);
	}
	expect(readmeProblems(`${source}\n\nThe shell example begins with \`bun ci &&\`.`)).toEqual([]);
	for (const setup of [
		"bun ci && bun run build",
		"bun ci && # Build before the recipes\nbun run build",
		"bun ci # install\nbun run build # compile",
		"bun ci && # install\n\n# Build Core\nbun run build",
	])
		expect(readmeProblems(source.replace("bun ci\nbun run build", setup))).toEqual([]);
});

test("README quoted pins and actual guide fragments", () => {
	const source = fixture;
	const check = (addition: string) => readmeProblems(`${source}\n\n${addition}\n`);
	for (const spec of [" =0.0.1", " ==0.0.1", "== 0.0.1", "v=0.0.1"]) {
		expect(check(`npx "@rolebook/cli@${spec}" --help`).join()).toContain("pins 0.0.1");
	}
	for (const example of [
		"~~~sh\nnpx @rolebook/cli@0.0.1&& true\n~~~",
		"~~~sh\nnpx @rolebook/cli@0.0.1\\\n  --help\n~~~",
		"~~~bash\nnpx @rolebook/cli@0.0.\\\n1 --help\n~~~",
		"Can I install @rolebook/cli@0.0.1?",
		"**@rolebook/cli@0.0.1**",
		"**@rolebook/cli@0.0.1**.",
		"@rolebook/cli@0.0.1,",
		"[@rolebook/cli@0.0.1](#development)",
		"__@rolebook/cli@0.0.1__",
	])
		expect(check(example).join()).toContain("pins 0.0.1");
	for (const tag of ["0.0.1_compat", "0.0.1__", "0.0.1~rc", "0.0.1!", "0.0.1**"]) {
		expect(check(`~~~sh\nnpx @rolebook/cli@${tag} --help\n~~~`)).toEqual([]);
		expect(check(`\`npx @rolebook/cli@${tag} --help\``)).toEqual([]);
	}
	expect(check("~~~sh\nnpx @rolebook/cli@0.0.1\\\n_compat --help\n~~~")).toEqual([]);
	expect(check("npx @rolebook/cli@ --help")).toEqual([]);
	expect(check("npx @rolebook/cli@^1.0.0&& true")).toEqual([]);
	expect(
		check(
			"[Link](https://rolebook.dev/docs/policies#title-policiesdescription-resources-and-actions-rules-wildcards-versions-and-the-policy-lifecycle)",
		).join(),
	).toContain("Broken README link");
	expect(check("## Useful for Θ\n\n[Link](#useful-for-θ)")).toEqual([]);
});

test("plain Markdown preserves a setext heading after a thematic break", () => {
	const root = join(import.meta.dir, "../..");
	const dir = mkdtempSync(join(import.meta.dir, ".readme-test-"));
	try {
		const file = join(dir, "guide.md");
		writeFileSync(file, "---\nFirst section\n---\n");
		const source = readFileSync(join(root, "README.md"), "utf8");
		expect(readmeProblems(`${source}\n\n[Guide](${relative(root, file)}#first-section)`)).toEqual(
			[],
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
