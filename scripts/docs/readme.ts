import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import inventory from "../../.github/ci/release-inventory.json";
import { readmePackages, readmePinProblems } from "../../.github/scripts/readme-packages";
import root from "../../package.json";
import { bundle } from "../../skills/manifest.json";

const repo = resolve(import.meta.dir, "../..");
const read = (file: string) => readFileSync(file, "utf8");
const packages = new Map(inventory.packages.map((pkg) => [pkg.name, pkg]));

const MARKETING_PAGES = new Set([
	"https://rolebook.dev/playground",
	"https://rolebook.dev/sponsors",
]);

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
		// These marketing pages are built outside the public docs tree.
		if (url.pathname === "/" || MARKETING_PAGES.has(url.href)) return true;
		const route = url.pathname.replace(/\.md$/, "").replace(/\/$/, "");
		if (!/^\/docs(?:\/|$)/.test(route) || route.endsWith("/index")) return false;
		const page = join(repo, "docs/site", route.slice("/docs".length));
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
	let source = file === join(repo, "README.md") ? text : read(file);
	if (file.endsWith(".mdx")) source = source.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
	const ids = new Set<string>();
	let heading = "";
	new HTMLRewriter()
		.on("h1,h2,h3,h4,h5,h6", {
			element(tag) {
				heading = "";
				tag.onEndTag(() => {
					const base = heading
						.trim()
						.toLowerCase()
						.replace(/&(?:amp|lt|gt|quot|#39);/g, "")
						.replace(/[^\p{L}\p{N}_ -]/gu, "")
						.replaceAll(" ", "-");
					let slug = base;
					for (let n = 1; ids.has(slug); n++) slug = `${base}-${n}`;
					ids.add(slug);
				});
			},
			text(chunk) {
				heading += chunk.text;
			},
		})
		.transform(Bun.markdown.html(source));
	try {
		return ids.has(decodeURIComponent(url.hash.slice(1)));
	} catch {
		return false;
	}
}

function commandsAndLinks(text: string) {
	const links: string[] = [];
	const blocks: { shell: boolean; lines: string[]; malformed: boolean }[] = [];
	let code = "";
	let fenced = false;
	new HTMLRewriter()
		.on("a[href], img[src], source[srcset]", {
			element(tag) {
				const srcset = tag.getAttribute("srcset");
				if (srcset) {
					for (const image of srcset.split(",")) links.push(image.trim().split(/\s+/)[0] ?? "");
				} else links.push(tag.getAttribute("href") ?? tag.getAttribute("src") ?? "");
			},
		})
		.on("pre", {
			element(tag) {
				fenced = true;
				tag.onEndTag(() => {
					fenced = false;
				});
			},
		})
		.on("code", {
			element(tag) {
				code = "";
				const lang = tag.getAttribute("class");
				if (lang && !/^language-(?:sh|bash|zsh|shell|console)$/.test(lang)) return;
				tag.onEndTag(() => {
					// Keep newlines until we know that each AND has a command on
					// both sides. A trailing AND may continue past comment lines.
					const commands = code.replaceAll("&amp;", "&").replace(/(^|[ \t]|&&)#.*$/gm, "$1");
					blocks.push({
						shell: fenced,
						malformed: /(?:^|\n)[ \t]*&&|&&\s*(?:&&|$)/.test(commands),
						lines: commands.split(/\n|&&/).map((line) => line.trim().replace(/\s+/g, " ")),
					});
				});
			},
			text(chunk) {
				code += chunk.text;
			},
		})
		.transform(Bun.markdown.html(text, { autolinks: true }));
	return { links, blocks };
}

function checkCommands(blocks: ReturnType<typeof commandsAndLinks>["blocks"], errors: string[]) {
	const commands = blocks.flatMap((block) => block.lines);
	if (!commands.some((line) => /^npm (?:install|i) @rolebook\/core$/.test(line)))
		errors.push("Missing README quick start: npm install @rolebook/core");
	if (!commands.includes("npx @rolebook/cli init"))
		errors.push("Missing README quick start: npx @rolebook/cli init");
	for (const { shell, lines, malformed } of blocks) {
		if (shell && malformed && lines.some((line) => line.startsWith("bun ")))
			errors.push("Missing command beside && in README");
		// Limit recipe blocks to a sequence we can verify without running a shell.
		const recipes = shell && lines.some((line) => line.startsWith("bun examples/"));
		let installed = false;
		let built = false;
		for (const line of lines) {
			if (
				recipes &&
				line &&
				line !== "bun ci" &&
				line !== "bun run build" &&
				!/^bun examples\/[\w./-]+$/.test(line)
			) {
				errors.push(`Unsupported README recipe command: ${line}`);
				continue;
			}
			if (line.includes("bun ") && /[|;&]/.test(line)) {
				errors.push(`Unsupported README shell command: ${line}`);
				continue;
			}
			if (!line.startsWith("bun ")) continue;
			if (line === "bun ci") {
				installed = true;
				built = false;
				continue;
			}
			const example = /^bun (examples(?:\/\S*)?)(?: |$)/.exec(line)?.[1];
			if (example) {
				if (
					example.includes("..") ||
					!statSync(join(repo, example), { throwIfNoEntry: false })?.isFile()
				)
					errors.push(`Missing README example: ${example}`);
				if (shell && !built) errors.push("Build Core before running README examples");
				continue;
			}
			const match = /^bun run (?:--cwd (packages\/[\w-]+) )?([\w:-]+)(?: |$)/.exec(line);
			const workspace = match?.[1];
			const name = match?.[2];
			const pkg = workspace ? join(repo, workspace, "package.json") : undefined;
			const scripts = pkg ? existsSync(pkg) && JSON.parse(read(pkg)).scripts : root.scripts;
			if (!name || !scripts || !Object.hasOwn(scripts, name))
				errors.push(`Unknown README script or command: ${line}`);
			if (
				shell &&
				["bun run build", "bun run verify", "bun run verify:docs"].includes(line) &&
				!installed
			)
				errors.push("Missing bun ci before README setup command");
			if (line === "bun run build") built = installed;
		}
	}
}

export function readmeProblems(text: string): string[] {
	const errors: string[] = [];
	const { links, blocks } = commandsAndLinks(text);
	for (const link of links) {
		if (!link || !linkExists(link, text)) errors.push(`Broken README link: ${link}`);
	}
	checkCommands(blocks, errors);
	errors.push(
		...readmePinProblems(
			text,
			new Map(inventory.packages.map((pkg) => [pkg.name, pkg.latestPublished ?? ""])),
		),
	);
	for (const { name, entry } of readmePackages(text)) {
		const pkg = packages.get(name);
		if (!pkg?.latestPublished) {
			errors.push(`Unknown or unpublished README package: ${name}`);
			continue;
		}
		if (entry) {
			const { exports } = JSON.parse(read(join(repo, pkg.directory, "package.json")));
			if (!Object.hasOwn(exports ?? {}, `.${entry}`))
				errors.push(`Unknown README export: ${name}${entry}`);
		}
	}
	for (const [, version] of text.matchAll(/Use Bun ([\d.]+),/gi)) {
		if (version !== root.packageManager.split("@")[1]) errors.push("Stale README Bun version");
	}
	for (const [, version] of text.matchAll(/skills bundle v?([\d.]+)/gi)) {
		if (version !== bundle.version) errors.push(`Stale README skills bundle version: ${version}`);
	}
	return errors;
}
