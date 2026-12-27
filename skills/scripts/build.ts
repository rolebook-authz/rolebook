import {
	copyFileSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { relative, resolve, sep } from "node:path";
import { parseFrontmatter } from "./lib/frontmatter.js";
import {
	BuildFailure,
	loadManifest,
	type Manifest,
	type Mode,
	REPO_ROOT,
	type Resolution,
	type Resolver,
	repoOwner,
	SKILLS_ROOT,
	type SkillSpec,
	validateManifest,
} from "./lib/manifest.js";
import {
	beforeYouStart,
	gateMarkdown,
	insertRequirements,
	joinSegments,
	packageNamesIn,
	posixRelative,
	readmeInstalls,
	requirementRows,
	resolvedSet,
	sourceLineLimits,
	validateLinks,
	validateSkillMarkdown,
	type WrittenFile,
} from "./lib/markdown.js";
import {
	apiCheckFor,
	assertMentions,
	collectPublicNames,
	exportIndex,
	type PublicNames,
	workspacePackageRoot,
} from "./lib/mentions.js";
import { resolveAll, skipReason } from "./lib/requirements.js";

export interface BuildOptions {
	readonly mode: Mode;
	readonly out: string;
	readonly src: string;
	readonly manifest: string;
	readonly resolver?: Resolver;
	/** Export-backed mention and API checks. Defaults to true when every requirement package is in the workspace. */
	readonly checkApis?: boolean;
}

export interface BuildResult {
	readonly files: readonly WrittenFile[];
	readonly shipped: readonly string[];
	readonly resolutions: ReadonlyMap<string, Resolution>;
	readonly skipped: readonly { readonly name: string; readonly reason: string }[];
}

interface RenderedSkill {
	readonly spec: SkillSpec;
	readonly resolved: readonly string[];
	readonly files: WrittenFile[];
}

function underSkills(path: string): string {
	const absolute = resolve(SKILLS_ROOT, path);
	const fromRoot = relative(SKILLS_ROOT, absolute);
	if (fromRoot === "" || fromRoot.startsWith("..")) {
		throw new BuildFailure(path, "output directory must stay inside skills/");
	}
	// Resolve rejects ".." but not a symlink. rmSync would follow skills/.release/link/victim
	// into the link target, so refuse before anything is deleted.
	let current = SKILLS_ROOT;
	for (const part of fromRoot.split(sep)) {
		if (part === "" || part === ".") continue;
		current = resolve(current, part);
		let linked = false;
		try {
			linked = lstatSync(current).isSymbolicLink();
		} catch (error) {
			if (isEnoent(error)) return absolute;
			throw error;
		}
		if (linked) {
			throw new BuildFailure(path, "output directory must stay inside skills/");
		}
	}
	return absolute;
}

function isEnoent(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function jsonText(value: unknown): string {
	return `${JSON.stringify(value, null, "\t")}\n`;
}

function readRootLicense(): string {
	const parsed = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
		license?: unknown;
	};
	if (typeof parsed.license !== "string" || parsed.license === "") {
		throw new BuildFailure(resolve(REPO_ROOT, "package.json"), "root package.json has no license");
	}
	return parsed.license;
}

function markdownSources(skillDir: string): string[] {
	const skillFile = resolve(skillDir, "SKILL.md");
	if (!readdirSync(skillDir).includes("SKILL.md")) {
		throw new BuildFailure(skillFile, "SKILL.md is missing");
	}
	const files = [skillFile];
	const references = resolve(skillDir, "references");
	if (readdirSync(skillDir).includes("references")) {
		for (const entry of readdirSync(references).sort()) {
			if (!entry.endsWith(".md")) continue;
			if (entry === "security-rules.md") {
				throw new BuildFailure(
					resolve(references, entry),
					"source skills must not contain security-rules.md",
				);
			}
			files.push(resolve(references, entry));
		}
	}
	if (readdirSync(skillDir).includes("security-rules.md")) {
		throw new BuildFailure(
			resolve(skillDir, "security-rules.md"),
			"source skills must not contain security-rules.md",
		);
	}
	return files;
}

function distPath(skill: string, sourceFile: string, skillDir: string): string {
	const relativePath = posixRelative(skillDir, sourceFile);
	return `skills/${skill}/${relativePath}`;
}

function renderSkill(
	spec: SkillSpec,
	srcDir: string,
	resolutions: ReadonlyMap<string, Resolution>,
	manifest: Manifest,
	knownIds: ReadonlySet<string>,
	securityRules: string,
): RenderedSkill | { skipped: string } {
	const reason = skipReason(spec.requires, spec.requiresAny, resolutions);
	if (reason) return { skipped: reason };
	const skillDir = resolve(srcDir, spec.name);
	const keep = (ids: readonly string[]) =>
		ids.every((id) => resolutions.get(id)?.resolved === true);
	const rendered: WrittenFile[] = [];
	const keptIds: string[] = [];
	for (const sourceFile of markdownSources(skillDir)) {
		const text = readFileSync(sourceFile, "utf8");
		const outputPath = distPath(spec.name, sourceFile, skillDir);
		sourceLineLimits(text, outputPath);
		if (outputPath.endsWith("/SKILL.md")) {
			const frontmatter = parseFrontmatter(text, outputPath);
			if (frontmatter.name !== spec.name) {
				throw new BuildFailure(outputPath, `frontmatter name must be ${spec.name}`);
			}
		}
		const segments = gateMarkdown(text, outputPath, keep, knownIds);
		for (const segment of segments) {
			for (const id of segment.ids) keptIds.push(id);
		}
		rendered.push({ path: outputPath, segments });
	}
	const resolved = resolvedSet(manifest, spec.requires, keptIds);
	const replacement = beforeYouStart(requirementRows(manifest, resolved, spec.requires));
	const withStart = rendered.map((file) => {
		if (!file.path.endsWith("/SKILL.md")) return file;
		return { path: file.path, segments: insertRequirements(file.segments, replacement, file.path) };
	});
	const rules = gateMarkdown(
		securityRules,
		`skills/${spec.name}/references/security-rules.md`,
		(ids) => ids.every((id) => resolved.includes(id)),
		knownIds,
	);
	const files = [
		...withStart.filter((file) => joinSegments(file.segments).trim() !== ""),
		{ path: `skills/${spec.name}/references/security-rules.md`, segments: rules },
	];
	return { spec, resolved, files };
}

/** Undefined when a requirement has no workspace package. Packages before it are still read. */
function workspacePublicNames(manifest: Manifest): PublicNames | undefined {
	const { requirements } = manifest;
	const missing = requirements.findIndex((requirement) => !workspacePackageRoot(requirement));
	if (missing === -1) return collectPublicNames(requirements, workspacePackageRoot);
	collectPublicNames(requirements.slice(0, missing), workspacePackageRoot);
	return undefined;
}

function validateOutput(
	files: readonly WrittenFile[],
	manifest: Manifest,
	titles: ReadonlyMap<string, string>,
	publicNames: () => PublicNames | undefined,
): void {
	const markdown = files.filter((file) => file.path.endsWith(".md"));
	for (const file of markdown) {
		const skill = /^skills\/([^/]+)\//.exec(file.path)?.[1];
		const title = file.path.endsWith("/SKILL.md") && skill ? titles.get(skill) : undefined;
		validateSkillMarkdown(joinSegments(file.segments), file.path, title);
	}
	validateLinks(markdown, manifest.bundle.repository);
	const readme = files.find((file) => file.path === "README.md");
	if (readme) readmeInstalls(joinSegments(readme.segments), manifest.bundle.repository);
	const names = publicNames();
	if (!names) return;
	const index = exportIndex(manifest.requirements, names);
	for (const file of markdown) {
		const skillName = /^skills\/([^/]+)\//.exec(file.path)?.[1];
		if (!skillName) continue;
		const spec = manifest.skills.find((skill) => skill.name === skillName);
		if (!spec) continue;
		const resolved = resolvedIdsOf(files, manifest, spec);
		assertMentions(file.path, file.segments, spec.requires, resolved, index);
		apiCheckFor(file.segments, spec.requires, resolved, manifest.requirements, names, file.path);
	}
}

function resolvedIdsOf(
	files: readonly WrittenFile[],
	manifest: Manifest,
	spec: SkillSpec,
): string[] {
	const kept: string[] = [];
	for (const file of files) {
		if (!file.path.startsWith(`skills/${spec.name}/`)) continue;
		if (file.path.endsWith("/security-rules.md")) continue;
		for (const segment of file.segments) kept.push(...segment.ids);
	}
	return resolvedSet(manifest, spec.requires, kept);
}

export async function build(options: BuildOptions): Promise<BuildResult> {
	const manifest = loadManifest(options.manifest);
	const canonical = resolve(options.src) === resolve(SKILLS_ROOT, "src");
	validateManifest(manifest, options.src, options.manifest, canonical);
	const resolutions = await resolveAll(manifest, options.mode, SKILLS_ROOT, options.resolver);
	const out = underSkills(options.out);
	rmSync(out, { recursive: true, force: true });
	mkdirSync(out, { recursive: true });

	const knownIds = new Set(manifest.requirements.map((requirement) => requirement.id));
	const securityRules = readFileSync(resolve(SKILLS_ROOT, "shared/security-rules.md"), "utf8");
	const shipped: RenderedSkill[] = [];
	const skipped: { name: string; reason: string }[] = [];
	for (const spec of manifest.skills) {
		const rendered = renderSkill(spec, options.src, resolutions, manifest, knownIds, securityRules);
		if ("skipped" in rendered) {
			console.log(`skipped ${spec.name}: ${rendered.skipped}`);
			skipped.push({ name: spec.name, reason: rendered.skipped });
			continue;
		}
		shipped.push(rendered);
	}
	if (options.mode === "release" && shipped.length === 0) {
		throw new BuildFailure(
			options.manifest,
			"release build ships zero skills because nothing is on npm yet",
		);
	}

	const files: WrittenFile[] = [];
	for (const skill of shipped) files.push(...skill.files);

	const license = readRootLicense();
	const plugin = {
		name: manifest.bundle.name,
		version: manifest.bundle.version,
		description: manifest.bundle.description,
		author: manifest.bundle.author,
		homepage: manifest.bundle.homepage,
		repository: manifest.bundle.repository,
		license,
		keywords: manifest.bundle.keywords,
	};
	const marketplace = {
		name: "rolebook",
		owner: { name: "Amakinto" },
		plugins: [
			{
				name: "rolebook",
				source: "./",
				description: manifest.bundle.description,
				version: manifest.bundle.version,
			},
		],
	};
	const skillPackages: Record<string, Record<string, string>> = {};
	for (const skill of shipped) {
		skillPackages[skill.spec.name] = packageNamesIn(manifest.requirements, skill.resolved);
	}
	const resolved: Record<string, { lowest: string; highest: string }> = {};
	for (const requirement of manifest.requirements) {
		const resolution = resolutions.get(requirement.id);
		if (!resolution?.resolved || !resolution.lowest || !resolution.highest) continue;
		resolved[requirement.package] = { lowest: resolution.lowest, highest: resolution.highest };
	}
	const sqlitePeers = Object.fromEntries(
		manifest.requirements.flatMap((item) =>
			item.sqliteRange && resolved[item.package] ? [[item.package, item.sqliteRange]] : [],
		),
	);
	const requirementsJson = {
		bundle: manifest.bundle.version,
		mode: options.mode,
		skills: skillPackages,
		...(resolved["@rolebook/sharing-sqlite"] ? { sqlitePeers } : {}),
		resolved,
	};
	const readme = readFileSync(resolve(SKILLS_ROOT, "public/README.md"), "utf8").replaceAll(
		"{{repo}}",
		repoOwner(manifest.bundle.repository),
	);
	const staticFiles: { path: string; text: string }[] = [
		{ path: ".plugin/plugin.json", text: jsonText(plugin) },
		{ path: ".claude-plugin/plugin.json", text: jsonText(plugin) },
		{ path: ".claude-plugin/marketplace.json", text: jsonText(marketplace) },
		{ path: "REQUIREMENTS.json", text: jsonText(requirementsJson) },
		{ path: "README.md", text: readme.endsWith("\n") ? readme : `${readme}\n` },
	];
	for (const file of staticFiles) {
		files.push({ path: file.path, segments: [{ text: file.text, ids: [] }] });
	}
	const licenseText = readFileSync(resolve(REPO_ROOT, "LICENSE"), "utf8");
	const noticeText = readFileSync(resolve(REPO_ROOT, "NOTICE"), "utf8");
	files.push({ path: "LICENSE", segments: [{ text: licenseText, ids: [] }] });
	files.push({ path: "NOTICE", segments: [{ text: noticeText, ids: [] }] });

	const titles = new Map(shipped.map((skill) => [skill.spec.name, skill.spec.title]));
	// By default a missing declaration is reported before any problem in the output.
	const names = options.checkApis === undefined ? workspacePublicNames(manifest) : undefined;
	validateOutput(files, manifest, titles, () =>
		options.checkApis ? workspacePublicNames(manifest) : names,
	);

	for (const file of files) {
		if (file.path === "LICENSE" || file.path === "NOTICE") continue;
		const destination = resolve(out, file.path);
		mkdirSync(resolve(destination, ".."), { recursive: true });
		writeFileSync(destination, joinSegments(file.segments));
	}
	copyFileSync(resolve(REPO_ROOT, "LICENSE"), resolve(out, "LICENSE"));
	copyFileSync(resolve(REPO_ROOT, "NOTICE"), resolve(out, "NOTICE"));
	if (readdirSync(out).includes(".mcp.json")) {
		throw new BuildFailure(resolve(out, ".mcp.json"), "dist/.mcp.json must not exist");
	}
	return {
		files,
		shipped: shipped.map((skill) => skill.spec.name),
		resolutions,
		skipped,
	};
}

function flag(argv: readonly string[], name: string, fallback: string): string {
	const index = argv.indexOf(name);
	const value = index === -1 ? undefined : argv[index + 1];
	if (index !== -1 && (!value || value.startsWith("--"))) {
		throw new BuildFailure(name, "missing value");
	}
	return value ?? fallback;
}

export async function main(argv: readonly string[]): Promise<number> {
	try {
		const mode = flag(argv, "--mode", "");
		if (mode !== "workspace" && mode !== "release") {
			throw new BuildFailure("--mode", "expected workspace or release");
		}
		await build({
			mode,
			out: flag(argv, "--out", "dist"),
			src: resolve(SKILLS_ROOT, flag(argv, "--src", "src")),
			manifest: resolve(SKILLS_ROOT, flag(argv, "--manifest", "manifest.json")),
		});
		return 0;
	} catch (error) {
		if (error instanceof BuildFailure) {
			console.error(`${error.file}: ${error.reason}`);
			return 1;
		}
		throw error;
	}
}

if (import.meta.main) {
	process.exit(await main(process.argv.slice(2)));
}
