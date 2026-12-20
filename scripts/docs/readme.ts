import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import inventory from "../../.github/ci/release-inventory.json";
import root from "../../package.json";
import { SQLITE_2_FLOORS } from "../../packages/cli/src/recipes";
import { bundle, requirements } from "../../skills/manifest.json";

const repo = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(file, "utf8");
const packages = new Map(inventory.packages.map((pkg) => [pkg.name, pkg]));

// Check the inline Markdown and HTML links used in the README. Map public guides
// to the candidate tree so a newly added guide can pass before deployment.
function linkExists(link: string, text: string): boolean {
	let url: URL;
	try {
		url = new URL(link, "https://checkout.invalid/README.md");
	} catch {
		return false;
	}
	if (url.protocol !== "https:") return false;
	let file: string;
	if (url.hostname === "checkout.invalid") {
		file = resolve(repo, url.pathname.slice(1));
	} else if (url.origin === "https://rolebook.dev") {
		if (url.pathname === "/") return true;
		if (!/^\/docs(?:\/|$)/.test(url.pathname)) return false;
		const page = join(repo, "docs/site", url.pathname.slice("/docs".length));
		file = existsSync(`${page}.mdx`) ? `${page}.mdx` : join(page, "index.mdx");
	} else if (url.hostname === "github.com") {
		return url.href === bundle.repository || url.href === `${inventory.repository}/issues`;
	} else {
		// Off-site reference links have no corresponding file in the release tree.
		return true;
	}
	if (!file.startsWith(repo + sep) || !existsSync(file)) return false;
	if (!url.hash) return true;
	if (!statSync(file).isFile()) return false;
	const source = file === join(repo, "README.md") ? text : read(file);
	return [...source.matchAll(/^#{1,6}\s+(.+)$/gm)].some(
		([, title]) =>
			title
				?.trim()
				.toLowerCase()
				.replace(/[^\w -]/g, "")
				.replaceAll(" ", "-") === url.hash.slice(1),
	);
}

export function readmeProblems(text: string): string[] {
	const errors: string[] = [];
	for (const [, link] of text.matchAll(/(?:\]\(|\b(?:src|srcset|href)=["'])([^"')\s]+)/g)) {
		if (link && !linkExists(link, text)) errors.push(`Broken README link: ${link}`);
	}
	for (const command of ["```sh\nnpm install @rolebook/core\n```", "`npx @rolebook/cli init`"]) {
		if (!text.includes(command)) errors.push(`Missing README quick start: ${command.trim()}`);
	}
	for (const [, workspace, name] of text.matchAll(
		/\bbun run (?:--cwd (packages\/[\w-]+) )?(\w[\w:-]*)/g,
	)) {
		const pkg = workspace ? join(repo, workspace, "package.json") : undefined;
		const scripts = pkg ? existsSync(pkg) && JSON.parse(read(pkg)).scripts : root.scripts;
		if (name && (!scripts || !Object.hasOwn(scripts, name)))
			errors.push(`Unknown README script: ${name}`);
	}
	for (const [, path] of text.matchAll(/\bbun (examples\/[\w./-]+)/g)) {
		if (path && (path.includes("..") || !existsSync(join(repo, path))))
			errors.push(`Missing README example: ${path}`);
	}
	for (const [, name, entry, version, label] of text.matchAll(
		/(@rolebook\/[\w-]+)(\/[\w/-]+)?(?:@([\w.-]+)|`\s+(\d+\.\d+\.\d+))?/g,
	)) {
		if (!name) continue;
		const pkg = packages.get(name);
		if (!pkg?.latestPublished) {
			errors.push(`Unknown or unpublished README package: ${name}`);
			continue;
		}
		const pin = version ?? label;
		if (pin && pin !== pkg.latestPublished)
			errors.push(`${name} pins ${pin}, expected ${pkg.latestPublished}`);
		if (entry) {
			const { exports } = JSON.parse(read(join(repo, pkg.directory, "package.json")));
			if (!Object.hasOwn(exports ?? {}, `.${entry}`))
				errors.push(`Unknown README export: ${name}${entry}`);
		}
	}
	if (!text.includes(`Use Bun ${root.packageManager.split("@")[1]},`))
		errors.push("Stale README Bun version");
	for (const [, version] of text.matchAll(/skills bundle v?([\d.]+)/gi)) {
		if (version !== bundle.version) errors.push(`Stale README skills bundle version: ${version}`);
	}
	if (!text.includes("](skills/manifest.json)") || !text.includes(`](${bundle.repository})`))
		errors.push("Missing README skills links");
	// Minimum versions are historical compatibility facts, not latest pins.
	const section = text.split("\n### SQLite 2.x\n")[1]?.split("\n#")[0] ?? "";
	const releases = new Map(Object.entries(SQLITE_2_FLOORS));
	for (const [, name, version] of section.matchAll(
		/^\|\s*`(@rolebook\/[\w-]+)`\s*\|\s*([^|]+)\|/gm,
	)) {
		if (!name || !version) continue;
		if (releases.get(name) !== `^${version.trim()}`)
			errors.push(`Incorrect or duplicate SQLite minimum for ${name}`);
		releases.delete(name);
	}
	for (const name of releases.keys()) errors.push(`Missing SQLite minimum for ${name}`);
	const major = requirements["sharing-sqlite"].range.match(/\d+/)?.[0];
	const mentions = [...text.matchAll(/`@rolebook\/sharing-sqlite`\s+(\d+)\.x/g)];
	if (!mentions.length || mentions.some(([, value]) => value !== major))
		errors.push("README SQLite major differs from skills");
	return errors;
}
