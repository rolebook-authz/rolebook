import { relative, resolve, sep } from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { BuildFailure, type Manifest, type Requirement, repoOwner } from "./manifest.js";

export interface Segment {
	readonly text: string;
	readonly ids: readonly string[];
}

export interface WrittenFile {
	/** Path relative to the output directory, using `/`. */
	readonly path: string;
	readonly segments: readonly Segment[];
}

const OPEN = /^<!-- rolebook:requires\s+([a-z0-9-]+(?:\s+[a-z0-9-]+)*) -->$/;
const CLOSE = "<!-- /rolebook:requires -->";
export const REQUIREMENTS_MARKER = "<!-- rolebook:requirements -->";

const FORBIDDEN_LITERALS = [
	"@rolebook/react",
	"<Can>",
	"ShareDialog",
	"pip install",
	"npx rolebook",
	"npx --no rolebook",
	"rolebook mcp",
	"mcp.rolebook.dev",
	"explain_access",
	"describe_access",
	"list_accessible",
	"grant_role",
	"get_policy",
	"list_roles",
	"diff_policy",
	"sdk_snippet",
] as const;

const ROLEBOOK_SKILLS = /rolebook\/skills(?![A-Za-z0-9-])/;
const INSTALLS_ROLEBOOK =
	/(?:^|[\s;|&])(?:add|install|i)\s+[^\n]*?(?:@rolebook\/|rolebook(?![\w-]))/;

export function lineCount(text: string): number {
	if (text === "") return 0;
	const parts = text.split("\n");
	return text.endsWith("\n") ? parts.length - 1 : parts.length;
}

export function joinSegments(segments: readonly Segment[]): string {
	return segments.map((segment) => segment.text).join("");
}

/**
 * Split a markdown file into gated segments. Markers are not part of the text.
 * A block is kept when `keep` returns true. Unclosed or nested markers fail.
 */
export function gateMarkdown(
	text: string,
	file: string,
	keep: (ids: readonly string[]) => boolean,
	knownIds?: ReadonlySet<string>,
): Segment[] {
	const lines = text.split("\n");
	const trailing = text.endsWith("\n");
	if (trailing) lines.pop();
	const segments: Segment[] = [];
	let buffer: string[] = [];
	let current: readonly string[] | undefined;
	const flush = (ids: readonly string[], kept: boolean) => {
		if (buffer.length === 0) return;
		const body = `${buffer.join("\n")}\n`;
		buffer = [];
		if (kept) segments.push({ text: body, ids });
	};
	for (const line of lines) {
		if (line === REQUIREMENTS_MARKER && current) {
			throw new BuildFailure(file, "requirements marker must not sit inside a gated block");
		}
		const open = OPEN.exec(line);
		if (open) {
			if (current) throw new BuildFailure(file, "gated blocks must not nest");
			flush([], true);
			const ids = (open[1] ?? "").split(/\s+/).filter(Boolean);
			if (ids.length === 0) throw new BuildFailure(file, "gated block must name a requirement");
			for (const id of ids) {
				if (knownIds && !knownIds.has(id))
					throw new BuildFailure(file, `unknown requirement ${id}`);
			}
			current = ids;
			continue;
		}
		if (line === CLOSE) {
			if (!current) throw new BuildFailure(file, "closing gate without an opening gate");
			flush(current, keep(current));
			current = undefined;
			continue;
		}
		buffer.push(line);
	}
	if (current) throw new BuildFailure(file, "gated block is not closed");
	flush([], true);
	return segments;
}

export function orderedIds(manifest: Manifest, ids: readonly string[]): string[] {
	const order = new Map(manifest.requirements.map((requirement, index) => [requirement.id, index]));
	return [...ids].sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
}

/** `requires` first, in manifest order, then every other resolved id in manifest order. */
export function resolvedSet(
	manifest: Manifest,
	requires: readonly string[],
	keptIds: readonly string[],
): string[] {
	const required = [...new Set(requires)];
	const covered = new Set(required);
	const additional = [...new Set(keptIds.filter((id) => !covered.has(id)))];
	return [...orderedIds(manifest, required), ...orderedIds(manifest, additional)];
}

export function beforeYouStart(
	rows: readonly {
		readonly packageName: string;
		readonly range: string;
		readonly needed: string;
		readonly sqliteRange?: string;
	}[],
): string {
	const table = rows
		.map((row) => `| \`${row.packageName}\` | \`${row.range}\` | ${row.needed} |`)
		.join("\n");
	const peers = rows.flatMap((row) =>
		row.sqliteRange ? [`\`${row.packageName}\` \`${row.sqliteRange}\``] : [],
	);
	const sqlite = peers.length
		? `\n\nWhen using SQLite, also check these ranges for any companions the app uses. Stop if a version is outside its range.\n\n${peers.join(", ")}.`
		: "";
	return `## Before you start

This skill is written for these package versions.

| Package | Supported versions | Needed for |
| --- | --- | --- |
${table}${sqlite}

1. Read the app's \`package.json\` and its lockfile. For each package above that the app uses, find
   the installed version in the lockfile or in \`node_modules/<package>/package.json\`.
2. Before you use a part of this skill, check its package. If the installed version is outside the
   supported range, stop. Tell the user the package, the installed version and the supported
   range. Do not upgrade or downgrade without their yes.
3. For a missing dependency, use the app's package manager and the scoped npm package from
   the table. Check the selected release and its peers first. The unscoped \`rolebook\` package
   is unrelated. If no published release supports the requested feature, stop and say what is missing.
4. Use only the APIs this skill and its \`references/\` show. If the task needs something they do not
   cover, say so and stop. Do not use an API you remember from elsewhere.
5. Read \`references/security-rules.md\` before writing code. Every rule there applies.`;
}

export function insertRequirements(
	segments: readonly Segment[],
	replacement: string,
	file: string,
): Segment[] {
	let seen = 0;
	const next = segments.map((segment) => {
		const count = segment.text.split(REQUIREMENTS_MARKER).length - 1;
		seen += count;
		if (count === 0) return segment;
		return { text: segment.text.replaceAll(REQUIREMENTS_MARKER, replacement), ids: segment.ids };
	});
	if (seen !== 1)
		throw new BuildFailure(file, "SKILL.md must contain the requirements marker once");
	return next;
}

export function requirementRows(
	manifest: Manifest,
	ids: readonly string[],
	requires: readonly string[],
): { packageName: string; range: string; needed: string; sqliteRange?: string }[] {
	const byId = new Map(manifest.requirements.map((requirement) => [requirement.id, requirement]));
	const required = new Set(requires);
	return ids.map((id) => {
		const requirement = byId.get(id);
		if (!requirement) throw new BuildFailure(id, "resolved requirement is missing");
		return {
			packageName: requirement.package,
			range: requirement.range,
			...(ids.includes("sharing-sqlite") && requirement.sqliteRange
				? { sqliteRange: requirement.sqliteRange }
				: {}),
			needed: required.has(id) ? "Always" : requirement.label,
		};
	});
}

export interface Fence {
	readonly info: string;
	readonly body: string;
	readonly lang: string;
	readonly file?: string;
	readonly noCheck: boolean;
}

export function parseFenceInfo(info: string): { lang: string; file?: string; noCheck: boolean } {
	const parts = info.trim().split(/\s+/).filter(Boolean);
	const lang = parts[0] ?? "";
	let file: string | undefined;
	let noCheck = false;
	for (const part of parts.slice(1)) {
		if (part === "no-check") noCheck = true;
		else if (part.startsWith("file=")) file = part.slice("file=".length);
		else throw new BuildFailure(info, `unknown fence flag ${part}`);
	}
	if (
		file !== undefined &&
		(file === "" || file.startsWith("/") || file.split("/").includes(".."))
	) {
		throw new BuildFailure(file, "fence file path must stay inside the skill");
	}
	return { lang, ...(file === undefined ? {} : { file }), noCheck };
}

/** Fenced blocks in reading order. */
export function fencesOf(text: string): Fence[] {
	const lines = text.split("\n");
	const fences: Fence[] = [];
	let openAt: number | undefined;
	let info = "";
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (openAt === undefined) {
			if (line.startsWith("```") && line.trim() !== "```") {
				openAt = index;
				info = line.slice(3);
			}
			continue;
		}
		if (line.trim() === "```") {
			const parsed = parseFenceInfo(info);
			fences.push({
				info: info.trim(),
				body: lines.slice(openAt + 1, index).join("\n"),
				lang: parsed.lang,
				...(parsed.file === undefined ? {} : { file: parsed.file }),
				noCheck: parsed.noCheck,
			});
			openAt = undefined;
		}
	}
	if (openAt !== undefined) throw new BuildFailure("markdown", "code fence is not closed");
	return fences;
}

export function withoutFences(text: string): string {
	const lines = text.split("\n");
	const kept: string[] = [];
	let open = false;
	for (const line of lines) {
		if (!open && line.startsWith("```")) {
			open = true;
			kept.push("");
			continue;
		}
		if (open) {
			if (line.trim() === "```") open = false;
			kept.push("");
			continue;
		}
		kept.push(line);
	}
	return kept.join("\n");
}

export function forbiddenHits(text: string): string[] {
	const hits: string[] = [];
	for (const literal of FORBIDDEN_LITERALS) {
		if (text.includes(literal)) hits.push(literal);
	}
	if (ROLEBOOK_SKILLS.test(text)) hits.push("rolebook/skills");
	return hits;
}

/** Forbidden strings outside gated blocks. */
export function forbiddenOutsideGates(text: string, file: string): string[] {
	const kept = gateMarkdown(text, file, () => false);
	return forbiddenHits(joinSegments(kept));
}

export function fenceInstallsRolebook(body: string): boolean {
	const packageLines = body
		.split("\n")
		.filter((line) => !line.trimStart().startsWith("/plugin "))
		.join("\n");
	return INSTALLS_ROLEBOOK.test(packageLines);
}

const R_COMBINING = /[\u0300-\u036f]/g;
const R_CONTROL = new RegExp(
	`[${Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("")}]`,
	"g",
);
const R_SPECIAL = /[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’–—<>,.?/]+/g;

/** GitHub heading slug, without the duplicate suffix. */
export function githubSlug(value: string): string {
	return value
		.normalize("NFKD")
		.replace(R_COMBINING, "")
		.replace(R_CONTROL, "")
		.replace(R_SPECIAL, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase();
}

export function headingSlugs(text: string): Set<string> {
	const slugs = new Set<string>();
	const counts = new Map<string, number>();
	const prose = withoutFences(text);
	for (const line of prose.split("\n")) {
		const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
		if (!match?.[2]) continue;
		const base = githubSlug(match[2].replace(/`/g, ""));
		if (base === "") continue;
		const seen = counts.get(base) ?? 0;
		counts.set(base, seen + 1);
		slugs.add(seen === 0 ? base : `${base}-${seen}`);
	}
	return slugs;
}

export interface MarkdownLink {
	readonly text: string;
	readonly href: string;
	readonly ids: readonly string[];
}

const LINK = /\[([^\]\n]*)\]\(([^)\s]+)\)/g;

export function linksIn(text: string, ids: readonly string[]): MarkdownLink[] {
	const links: MarkdownLink[] = [];
	const prose = withoutFences(text);
	for (const match of prose.matchAll(LINK)) {
		const start = match.index ?? 0;
		if (prose[start - 1] === "!") continue;
		const textContent = match[1] ?? "";
		const href = match[2] ?? "";
		links.push({ text: textContent, href, ids });
	}
	return links;
}

function skillRoot(path: string): string | undefined {
	const match = /^skills\/([^/]+)\//.exec(path);
	return match?.[1] ? `skills/${match[1]}` : undefined;
}

export function validateLinks(files: readonly WrittenFile[], repository: string): void {
	const byPath = new Map(files.map((file) => [file.path, file]));
	const gateOf = new Map<string, readonly string[] | "open">();
	for (const file of files) {
		const content = file.segments.filter((segment) => segment.text.trim() !== "");
		if (content.some((segment) => segment.ids.length === 0) || content.length === 0) {
			gateOf.set(file.path, "open");
			continue;
		}
		let intersection = new Set(content[0]?.ids ?? []);
		for (const segment of content.slice(1)) {
			intersection = new Set([...intersection].filter((id) => segment.ids.includes(id)));
		}
		gateOf.set(file.path, intersection.size > 0 ? [...intersection] : []);
	}
	for (const file of files) {
		if (!file.path.endsWith(".md")) continue;
		for (const segment of file.segments) {
			for (const link of linksIn(segment.text, segment.ids)) {
				validateOneLink(file.path, link, byPath, gateOf, repository);
			}
		}
	}
}

function validateOneLink(
	from: string,
	link: MarkdownLink,
	byPath: ReadonlyMap<string, WrittenFile>,
	gateOf: ReadonlyMap<string, readonly string[] | "open">,
	repository: string,
): void {
	const href = link.href;
	if (href.startsWith("https://") || href.startsWith("http://")) {
		const allowed =
			href.startsWith("https://rolebook.dev/") ||
			href === repository ||
			href.startsWith(`${repository}/`);
		if (!allowed) throw new BuildFailure(from, `absolute link is not allowed: ${href}`);
		return;
	}
	if (href.startsWith("#")) {
		assertAnchor(from, href.slice(1), byPath.get(from));
		return;
	}
	const hash = href.indexOf("#");
	const pathPart = hash === -1 ? href : href.slice(0, hash);
	const anchor = hash === -1 ? undefined : href.slice(hash + 1);
	const root = skillRoot(from);
	if (!root || pathPart === "")
		throw new BuildFailure(from, `relative link must stay inside the skill: ${href}`);
	const base = from.split("/").slice(0, -1).join("/");
	const target = normalizePosix(`${base}/${pathPart}`);
	if (!target.startsWith(`${root}/`)) {
		throw new BuildFailure(from, `relative link leaves the skill: ${href}`);
	}
	const targetFile = byPath.get(target);
	if (!targetFile) throw new BuildFailure(from, `link target does not exist: ${href}`);
	if (anchor) assertAnchor(from, anchor, targetFile);
	const gate = gateOf.get(target);
	if (gate === "open" || gate === undefined) return;
	if (gate.length > 0) {
		if (!gate.every((id) => link.ids.includes(id))) {
			throw new BuildFailure(from, `link to gated ${target} must sit inside ${gate.join(" ")}`);
		}
		return;
	}
	const content = targetFile.segments.filter((segment) => segment.text.trim() !== "");
	const covered = content.some(
		(segment) => segment.ids.length > 0 && segment.ids.every((id) => link.ids.includes(id)),
	);
	if (!covered)
		throw new BuildFailure(from, `link to gated ${target} must sit inside one of its gates`);
}

function assertAnchor(from: string, anchor: string, file: WrittenFile | undefined): void {
	if (!file) throw new BuildFailure(from, `missing anchor target #${anchor}`);
	const slugs = headingSlugs(joinSegments(file.segments));
	if (!slugs.has(anchor))
		throw new BuildFailure(from, `anchor #${anchor} does not match a heading in ${file.path}`);
}

function normalizePosix(path: string): string {
	const parts: string[] = [];
	for (const part of path.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) return `../${path}`;
			parts.pop();
			continue;
		}
		parts.push(part);
	}
	return parts.join("/");
}

export function validateFences(text: string, file: string): void {
	const generated = generatedRange(text);
	const fences = fencesOf(text);
	let cursor = 0;
	const lines = text.split("\n");
	let searchFrom = 0;
	for (const fence of fences) {
		const start = lines.findIndex(
			(line, index) =>
				index >= searchFrom && line.startsWith("```") && line.slice(3).trim() === fence.info,
		);
		if (start === -1) continue;
		searchFrom = start + 1;
		if (fence.lang === "json") {
			try {
				JSON.parse(fence.body);
			} catch (error) {
				throw new BuildFailure(
					file,
					error instanceof Error ? error.message : "json block did not parse",
				);
			}
		}
		if (fence.lang === "ts" && fence.noCheck) {
			const previous = previousParagraph(lines, start);
			if (!previous.startsWith("Do not:")) {
				throw new BuildFailure(
					file,
					"ts no-check blocks must follow a paragraph that starts with Do not:",
				);
			}
		}
		const insideGenerated =
			generated !== undefined && start > generated.start && start < generated.end;
		if (!insideGenerated && fenceInstallsRolebook(fence.body)) {
			throw new BuildFailure(file, "package install commands belong only in Before you start");
		}
		cursor = start;
	}
	void cursor;
}

function generatedRange(text: string): { start: number; end: number } | undefined {
	const lines = text.split("\n");
	const start = lines.indexOf("## Before you start");
	if (start === -1) return undefined;
	let end = lines.findIndex((line, index) => index > start && line.startsWith("## "));
	if (end === -1) end = lines.length;
	return { start, end };
}

function previousParagraph(lines: readonly string[], fenceStart: number): string {
	let index = fenceStart - 1;
	while (index >= 0 && (lines[index] ?? "").trim() === "") index -= 1;
	const paragraph: string[] = [];
	while (index >= 0 && (lines[index] ?? "").trim() !== "") {
		paragraph.unshift(lines[index] ?? "");
		index -= 1;
	}
	return paragraph.join("\n").trim();
}

export function validateSkillMarkdown(text: string, file: string, title: string | undefined): void {
	if (file.endsWith("/SKILL.md") || file === "SKILL.md") {
		const frontmatter = parseFrontmatter(text, file);
		if (
			title &&
			!frontmatter.body.startsWith(`# ${title}\n`) &&
			frontmatter.body.trimStart() !== "" &&
			!frontmatter.body.replace(/^\n+/, "").startsWith(`# ${title}\n`) &&
			!frontmatter.body.replace(/^\n+/, "").startsWith(`# ${title}\r`)
		) {
			const body = frontmatter.body.replace(/^\n+/, "");
			if (!body.startsWith(`# ${title}\n`) && body !== `# ${title}`) {
				throw new BuildFailure(file, `body must start with # ${title}`);
			}
		}
		if (lineCount(frontmatter.body) > 300)
			throw new BuildFailure(file, "SKILL.md body exceeds 300 lines");
		if (text.includes(REQUIREMENTS_MARKER)) {
			throw new BuildFailure(file, "dist SKILL.md must not still contain the requirements marker");
		}
	} else if (lineCount(text) > 600) {
		throw new BuildFailure(file, "reference file exceeds 600 lines");
	}
	if (text.includes("<!-- rolebook:requires") || text.includes("<!-- /rolebook:requires")) {
		throw new BuildFailure(file, "gate markers must not appear in output");
	}
	const hits = forbiddenHits(text);
	if (hits.length > 0) throw new BuildFailure(file, `forbidden text: ${hits.join(", ")}`);
	validateFences(text, file);
}

export function sourceLineLimits(text: string, file: string): void {
	if (file.endsWith("/SKILL.md")) {
		const frontmatter = parseFrontmatter(text, file);
		if (lineCount(frontmatter.body) > 300)
			throw new BuildFailure(file, "SKILL.md body exceeds 300 lines");
		const markers = frontmatter.body.split(REQUIREMENTS_MARKER).length - 1;
		if (markers !== 1)
			throw new BuildFailure(file, "SKILL.md must contain the requirements marker once");
		return;
	}
	if (text.includes(REQUIREMENTS_MARKER)) {
		throw new BuildFailure(file, "the requirements marker is only allowed in SKILL.md");
	}
	if (lineCount(text) > 600) throw new BuildFailure(file, "reference file exceeds 600 lines");
}

export function posixRelative(from: string, to: string): string {
	return relative(resolve(from), resolve(to)).split(sep).join("/");
}

export function packageNamesIn(
	requirements: readonly Requirement[],
	ids: readonly string[],
): Record<string, string> {
	const byId = new Map(requirements.map((requirement) => [requirement.id, requirement]));
	const record: Record<string, string> = {};
	for (const id of ids) {
		const requirement = byId.get(id);
		if (requirement) record[requirement.package] = requirement.range;
	}
	return record;
}

export function readmeInstalls(readme: string, repository: string): void {
	const owner = repoOwner(repository);
	const required = `npx plugins@1.3.6 add ${owner}`;
	if (!readme.includes(required)) throw new BuildFailure("README.md", `missing ${required}`);
	const owners = readme.match(/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+/g) ?? [];
	for (const found of owners) {
		if (found !== owner && found.includes("/")) {
			const name = found.split("/")[0];
			if (name && name !== "node_modules" && /[A-Z]/.test(name) && name !== owner.split("/")[0]) {
				throw new BuildFailure("README.md", `unexpected owner in ${found}`);
			}
		}
	}
	if (ROLEBOOK_SKILLS.test(readme))
		throw new BuildFailure("README.md", "README must not name rolebook/skills");
}
