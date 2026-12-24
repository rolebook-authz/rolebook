import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { satisfies, validRange } from "semver";
import inventory from "../../.github/ci/release-inventory.json";
import mcpListing from "../../packages/cli/server.json";
import { SQLITE_2_FLOORS } from "../../packages/cli/src/recipes";
import manifest from "../../skills/manifest.json";
import { readmeProblems } from "./readme";

const root = resolve(import.meta.dir, "../..");
const site = "https://rolebook.dev";
const skillsPath = "/docs/agents/skills";
const packages = inventory.packages;
const { bundle, skills } = manifest;
const read = (file: string) => readFileSync(join(root, file), "utf8");

type Release = { name: string; latestPublished: string | null };

export function installationProblems(text: string, releases: readonly Release[]): string[] {
	const errors: string[] = [];
	const expected = new Map<string, string>();
	for (const { name, latestPublished } of releases) {
		if (latestPublished === null) continue;
		if (expected.has(name)) errors.push(`Duplicate inventory record for ${name}`);
		expected.set(name, latestPublished);
	}
	const rows = text.matchAll(/^\|\s*`(@rolebook\/[\w-]+)`\s*\|\s*([^|\n]*)\|/gm);
	for (const [, name, raw] of rows) {
		if (!name || !raw) continue;
		const version = raw.trim();
		// The separate "You supply" table also starts with package names.
		if (!/^\d/.test(version)) continue;
		const published = expected.get(name);
		if (!published) errors.push(`Unknown or duplicate installation row for ${name}`);
		else if (published !== version) errors.push(`${name} lists ${version}, expected ${published}`);
		expected.delete(name);
	}
	for (const name of expected.keys()) errors.push(`Missing installation row for ${name}`);
	return errors;
}

/** An install command must not hold readers back from the release the page lists as current. */
export function installPinProblems(text: string, releases: readonly Release[]): string[] {
	const published = new Map(releases.map(({ name, latestPublished }) => [name, latestPublished]));
	const errors: string[] = [];
	for (const [pin, name, spec] of text.matchAll(/(@rolebook\/[\w-]+)@([^\s`"']+)/g)) {
		if (!name || !spec) continue;
		const latest = published.get(name);
		if (!latest) errors.push(`${pin} is not a published package`);
		else if (!validRange(spec) || !satisfies(latest, spec))
			errors.push(`${pin} does not install the published ${latest}`);
	}
	return errors;
}

type McpListing = { version: string; packages: { identifier: string; version: string }[] };

export function mcpListingProblems(listing: McpListing, releases: readonly Release[]): string[] {
	const name = "@rolebook/cli";
	const latest = releases.find((release) => release.name === name)?.latestPublished;
	const entries = listing.packages.filter(({ identifier }) => identifier === name);
	if (!latest || entries.length !== 1)
		return [`The MCP listing must name the published ${name} once`];
	return [listing, ...entries]
		.filter(({ version }) => version !== latest)
		.map(({ version }) => `packages/cli/server.json lists ${version}, expected ${name} ${latest}`);
}

export function sqliteProblems(text: string): string[] {
	const errors: string[] = [];
	// Minimum versions are historical compatibility facts, not latest pins.
	const section = text.split("\n### SQLite compatibility\n")[1]?.split("\n#")[0] ?? "";
	const releases = new Map(Object.entries(SQLITE_2_FLOORS));
	for (const [, version, name] of section.matchAll(
		/^\|[ \t]*([^|\n]+)\|[ \t]*`(@rolebook\/[\w-]+)`[ \t]*\|/gm,
	)) {
		if (!name || !version) continue;
		if (releases.get(name) !== `^${version.trim()}`)
			errors.push(`Incorrect or duplicate SQLite minimum for ${name}`);
		releases.delete(name);
	}
	for (const name of releases.keys()) errors.push(`Missing SQLite minimum for ${name}`);
	const major = manifest.requirements["sharing-sqlite"].range.match(/\d+/)?.[0];
	const mentions = [...text.matchAll(/`@rolebook\/sharing-sqlite`\s+(\d+)\.x/g)];
	if (!mentions.length || mentions.some(([, value]) => value !== major))
		errors.push("Installation SQLite major differs from skills");
	return errors;
}

export function skillsProblems(text: string): string[] {
	const errors: string[] = [];
	for (const required of [
		`\`${bundle.name}\` ${bundle.version})`,
		bundle.repository,
		...Object.keys(skills).map((name) => `(${skillsPath}/${name})`),
	]) {
		if (!text.includes(required)) errors.push(`Missing skills metadata or link: ${required}`);
	}
	return errors;
}

// A stale guide can still return 200. Compare its entry list with the reviewed source.
export function guideProblems(text: string): string[] {
	const guide = read("docs/site/better-auth.mdx");
	const entries = guide.matchAll(/^\| `(@rolebook\/better-auth[\w/-]*)` \|/gm);
	const errors: string[] = [];
	for (const [, entry] of entries) {
		if (!text.includes(`| \`${entry}\` |`)) errors.push(`Missing Better Auth entry: ${entry}`);
	}
	for (const feature of ["## Delegated operations", "BETTER_AUTH_INCOMPATIBLE"]) {
		if (guide.includes(feature) && !text.includes(feature)) {
			errors.push(`Missing Better Auth guidance: ${feature}`);
		}
	}
	return errors;
}

export function pluginProblems(plugin: Record<string, unknown>): string[] {
	const errors: string[] = [];
	for (const field of ["name", "version", "homepage", "repository"] as const) {
		if (plugin[field] !== bundle[field])
			errors.push(`Plugin ${field} is ${String(plugin[field])}, expected ${bundle[field]}`);
	}
	return errors;
}

export function sourceProblems(): string[] {
	const installation = read("docs/site/installation.mdx");
	const errors = installationProblems(installation, packages);
	errors.push(...installPinProblems(installation, packages));
	errors.push(...mcpListingProblems(mcpListing, packages));
	errors.push(...sqliteProblems(installation));
	errors.push(...readmeProblems(read("README.md")));
	errors.push(...skillsProblems(read("docs/site/agents/skills/index.mdx")));
	if (
		bundle.homepage !== `${site}${skillsPath}` ||
		!read("skills/public/README.md").includes(`Docs: ${bundle.homepage}\n`)
	) {
		errors.push("The plugin homepage and README must point to the public skills guide");
	}
	for (const [name, spec] of Object.entries(skills)) {
		const source = read(`skills/src/${name}/SKILL.md`);
		const page = read(`docs/site/agents/skills/${name}.mdx`);
		if (
			!source.split("\n").includes(`name: ${name}`) ||
			!page.includes(`title: ${JSON.stringify(spec.title)}\n`)
		) {
			errors.push(`The source and generated guide disagree for ${name}`);
		}
	}
	for (const file of readdirSync(join(root, "skills/src"), { recursive: true, encoding: "utf8" })) {
		if (!file.endsWith(".md")) continue;
		for (const [, slug] of read(`skills/src/${file}`).matchAll(
			/\]\(https:\/\/rolebook\.dev\/docs\/([\w/-]+)(?:#[^)]*)?\)/g,
		)) {
			if (
				!existsSync(join(root, `docs/site/${slug}.mdx`)) &&
				!existsSync(join(root, `docs/site/${slug}/index.mdx`))
			) {
				errors.push(`${file} links to missing docs page /docs/${slug}`);
			}
		}
	}
	return errors;
}

const htmlPages = new Map<string, { heading: string; marker: string }>([
	["/", { heading: "Your app's permissions,", marker: "Rolebook decides what they can do." }],
	[
		"/agents",
		{ heading: "Set up Rolebook with your coding agent", marker: "rolebook-authz/rolebook-skills" },
	],
	["/docs/installation", { heading: "Installation", marker: "@rolebook/core" }],
	["/docs/better-auth", { heading: "Better Auth plugin", marker: "@rolebook/better-auth/core" }],
	[skillsPath, { heading: "Skills", marker: "rolebook-authz/rolebook-skills" }],
]);
for (const [name, skill] of Object.entries(skills)) {
	htmlPages.set(`${skillsPath}/${name}`, {
		heading: skill.title,
		marker: `The ${name} agent skill.`,
	});
}

function htmlProblems(path: string, body: string, finalUrl: string): string[] {
	// With the marketing page disabled the site redirects /agents to the public guide.
	const destination = new URL(finalUrl);
	const actual = destination.pathname.replace(/\/$/, "") || "/";
	if (
		destination.origin !== site ||
		(actual !== path && !(path === "/agents" && actual === skillsPath))
	) {
		return [`Unexpected redirect to ${finalUrl}`];
	}
	const page = htmlPages.get(actual);
	if (!page) return [`Unknown page ${actual}`];
	const canonicals: string[] = [];
	let heading = "";
	let content = "";
	new HTMLRewriter()
		.on("head link[rel=canonical]", {
			element(link) {
				canonicals.push(link.getAttribute("href") ?? "");
			},
		})
		.on("main h1", {
			text(chunk) {
				heading += chunk.text;
			},
		})
		.on("main p, main code, main td", {
			text(chunk) {
				content += chunk.text;
			},
		})
		.transform(body);
	const errors: string[] = [];
	const expected = `${site}${actual}`;
	if (
		canonicals.length !== 1 ||
		canonicals[0]?.replace(/\/$/, "") !== expected.replace(/\/$/, "")
	) {
		errors.push(`Expected one canonical link to ${expected}`);
	}
	heading = heading
		.replace(/&#39;|&apos;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
	if (!heading) errors.push("Missing page heading");
	else if (actual === "/" ? !heading.startsWith(page.heading) : heading !== page.heading) {
		errors.push(`Expected page heading "${page.heading}", got "${heading}"`);
	}
	if (!content.includes(page.marker)) errors.push(`Missing page content: ${page.marker}`);
	return errors;
}

type ReadPublic = (url: string) => Promise<{ url: string; body: string }>;
const get: ReadPublic = async (url) => {
	const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return { url: response.url, body: await response.text() };
};

// Run against a reviewed release checkout after promotion. Ordinary PR checks stay offline.
export function pluginPaths(directory: string): string[] {
	const paths = readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith("."))
		.map((entry) => `${entry.name}/plugin.json`)
		.filter((file) => existsSync(join(directory, file)));
	if (paths.length === 0) throw new Error("No plugin manifests in the built skills bundle");
	return paths.sort();
}

export async function liveProblems(
	paths: readonly string[],
	request: ReadPublic = get,
): Promise<string[]> {
	const errors: string[] = [];
	const check = async (url: string, inspect: (body: string, finalUrl: string) => string[]) => {
		try {
			const response = await request(url);
			const results = inspect(response.body, response.url);
			for (const issue of results) errors.push(`${url}: ${issue}`);
		} catch (error) {
			errors.push(`${url}: ${String(error)}`);
		}
	};
	const raw = "https://raw.githubusercontent.com/rolebook-authz/rolebook-skills/main";
	const tasks = [
		check(`${site}/docs/installation.md`, (body) => [
			...installationProblems(body, packages),
			...installPinProblems(body, packages),
		]),
		check(`${site}${skillsPath}.md`, skillsProblems),
		check(`${site}/docs/better-auth.md`, guideProblems),
		check(`${site}/llms-full.txt`, (body) => [
			...installationProblems(body, packages),
			...skillsProblems(body),
			...guideProblems(body),
		]),
		...paths.map((file) => check(`${raw}/${file}`, (body) => pluginProblems(JSON.parse(body)))),
		...[...htmlPages.keys()].map((path) =>
			check(`${site}${path}`, (body, finalUrl) => htmlProblems(path, body, finalUrl)),
		),
	];
	for (const { name, latestPublished } of packages) {
		if (!latestPublished) continue;
		tasks.push(
			check(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`, (body) => {
				const record = JSON.parse(body);
				return record.name === name && record.version === latestPublished
					? []
					: [`Expected ${name}@${latestPublished}, got ${record.name}@${record.version}`];
			}),
		);
	}
	await Promise.all(tasks);
	return errors.sort();
}

if (import.meta.main) {
	const errors = process.argv.includes("--live")
		? await liveProblems(pluginPaths(join(root, "skills/dist")))
		: sourceProblems();
	if (errors.length) {
		console.error(errors.join("\n"));
		process.exitCode = 1;
	} else
		console.log(
			`Release content verified for ${packages.length} packages and ${Object.keys(skills).length} skills.`,
		);
}
