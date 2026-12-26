import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, sep } from "node:path";
import { build } from "./build.js";
import { extractSnippets } from "./extract-snippets.js";
import { hashArtifact } from "./lib/artifact.js";
import { readPublicNames } from "./lib/exports.js";
import {
	BuildFailure,
	loadManifest,
	type Manifest,
	REPO_ROOT,
	type Requirement,
	type Resolution,
	SKILLS_ROOT,
	type SkillSpec,
} from "./lib/manifest.js";
import { resolvedSet, type WrittenFile } from "./lib/markdown.js";
import {
	apiCheckCompilerOptions,
	assertMentions,
	collectMethodAssertions,
	indexFromPackages,
} from "./lib/mentions.js";
import {
	type PublishedVersionLookup,
	publishedVersionSnapshot,
	resolveRelease,
} from "./lib/requirements.js";

const HONO_RANGE = ">=4.12.34 <5 || >=5.0.3 <6";

function fail(file: string, reason: string): never {
	throw new BuildFailure(file, reason);
}

function git(args: readonly string[]): string {
	return execFileSync("git", [...args], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
}

function commandOutput(args: readonly string[]): string {
	const output = execFileSync("bunx", [...args], { cwd: SKILLS_ROOT, encoding: "utf8" });
	process.stdout.write(output);
	return output.replaceAll(new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g"), "");
}

function assertOnePlugin(output: string, expected: readonly string[], file: string): void {
	if (!output.includes("Found 1 local plugin")) {
		fail(file, "plugins discover did not list one local plugin");
	}
	const count = /(\d+)\s+skills/.exec(output);
	if (count?.[1] !== String(expected.length) || !/\brolebook\b/.test(output)) {
		fail(file, `plugins discover listed ${count?.[1] ?? "no"} skills`);
	}
}

function assertSkillList(output: string, expected: readonly string[], file: string): void {
	const found = new Set<string>();
	for (const line of output.split("\n")) {
		const match = /(rolebook-[a-z0-9-]+)/.exec(line);
		const name = match?.[1];
		if (!name) continue;
		const rest = line.replaceAll(name, "").replaceAll(/[^\p{L}\p{N}]+/gu, "");
		if (rest === "") found.add(name);
	}
	const got = [...found].sort();
	const want = [...expected].sort();
	if (got.join("\n") !== want.join("\n")) {
		fail(file, `skills list ${got.join(", ") || "nothing"}; expected ${want.join(", ")}`);
	}
}

function typescriptVersion(): string {
	const parsed = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
		devDependencies?: { typescript?: string };
	};
	const declared = parsed.devDependencies?.typescript;
	if (!declared) fail(resolve(REPO_ROOT, "package.json"), "typescript version is missing");
	const installed = JSON.parse(
		readFileSync(resolve(REPO_ROOT, "node_modules/typescript/package.json"), "utf8"),
	) as {
		version?: string;
	};
	if (typeof installed.version !== "string")
		fail("typescript", "installed typescript has no version");
	return installed.version;
}

async function exactVersion(
	lookup: PublishedVersionLookup,
	packageName: string,
	range: string,
	which: "lowest" | "highest",
	peerRange?: string,
): Promise<string> {
	const versions = await lookup(packageName);
	if (versions === "unpublished") fail(packageName, `${packageName} is unpublished`);
	return selectVersion(packageName, versions, range, which, peerRange);
}

export function selectVersion(
	packageName: string,
	versions: readonly string[],
	range: string,
	which: "lowest" | "highest",
	peerRange?: string,
): string {
	const matches = versions.filter(
		(version) =>
			Bun.semver.satisfies(version, range) &&
			(!peerRange || Bun.semver.satisfies(version, peerRange)),
	);
	matches.sort((left, right) => Bun.semver.order(left, right));
	const chosen = which === "lowest" ? matches[0] : matches[matches.length - 1];
	if (!chosen)
		fail(
			packageName,
			`no published version satisfies ${range}${peerRange ? ` and ${peerRange}` : ""}`,
		);
	return chosen;
}

function shippedRequirements(manifest: Manifest, files: readonly WrittenFile[]): Requirement[] {
	const used = new Set<string>();
	for (const file of files) {
		if (!file.path.endsWith(".md") || !file.path.startsWith("skills/")) continue;
		if (file.path.endsWith("/security-rules.md")) continue;
		for (const segment of file.segments) {
			for (const id of segment.ids) used.add(id);
		}
	}
	for (const skill of manifest.skills) {
		if (files.some((file) => file.path === `skills/${skill.name}/SKILL.md`)) {
			for (const id of skill.requires) used.add(id);
		}
	}
	return manifest.requirements.filter((requirement) => used.has(requirement.id));
}

async function installExact(
	label: string,
	requirements: readonly Requirement[],
	which: "lowest" | "highest",
	lookup: PublishedVersionLookup,
): Promise<string> {
	const dependencies: Record<string, string> = {
		"bun-types": "1.4.3",
		typescript: typescriptVersion(),
	};
	const sqlite = requirements.some((item) => item.id === "sharing-sqlite");
	for (const requirement of requirements) {
		dependencies[requirement.package] = await exactVersion(
			lookup,
			requirement.package,
			requirement.range,
			which,
			sqlite ? requirement.sqliteRange : undefined,
		);
	}
	dependencies.hono = await exactVersion(lookup, "hono", HONO_RANGE, which);
	const dir = mkdtempSync(resolve(tmpdir(), `rolebook-skills-${label}-`));
	try {
		writeFileSync(
			resolve(dir, "package.json"),
			`${JSON.stringify({ name: `rolebook-skills-${label}`, private: true, dependencies }, null, "\t")}\n`,
		);
		execFileSync("bun", ["install"], { cwd: dir, stdio: "inherit" });
		for (const name of Object.keys(dependencies)) resolveInstalled(name, dir);
		return dir;
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

/** Runtime packages resolve their entrypoint. `bun-types` ships declarations only. */
export function resolveInstalled(name: string, dir: string): string {
	const resolved =
		name === "bun-types" ? resolveTypeOnlyPackage(name, dir) : Bun.resolveSync(name, dir);
	if (!isInside(resolved, dir)) fail(resolved, `${name} did not resolve inside ${dir}`);
	return resolved;
}

function resolveTypeOnlyPackage(name: string, dir: string): string {
	const packageJson = Bun.resolveSync(`${name}/package.json`, dir);
	if (!isInside(packageJson, dir)) fail(packageJson, `${name} did not resolve inside ${dir}`);
	const parsed = JSON.parse(readFileSync(packageJson, "utf8")) as { types?: unknown };
	if (typeof parsed.types !== "string" || parsed.types === "") return packageJson;
	const typesFile = resolve(dirname(packageJson), parsed.types);
	if (!isInside(typesFile, dir)) fail(typesFile, `${name} did not resolve inside ${dir}`);
	if (!existsSync(typesFile)) fail(typesFile, `${name} types entry is missing`);
	return typesFile;
}

function isInside(resolved: string, dir: string): boolean {
	if (resolved.startsWith(dir)) return true;
	const root = realpathSync(dir);
	return resolved === root || resolved.startsWith(`${root}${sep}`);
}

export function compileInstalledProject(dir: string, methodAssertions: string): void {
	writeFileSync(resolve(dir, "api-methods.ts"), methodAssertions);
	compileIsolated(dir);
}

function compileIsolated(dir: string): void {
	const config = {
		compilerOptions: apiCheckCompilerOptions(),
		include: [".snippets/**/*.ts", "tests/snippet-globals.d.ts", "api-methods.ts"],
	};
	writeFileSync(resolve(dir, "tsconfig.json"), `${JSON.stringify(config, null, "\t")}\n`);
	execFileSync(resolve(REPO_ROOT, "node_modules/.bin/tsc"), ["-p", resolve(dir, "tsconfig.json")], {
		cwd: dir,
		stdio: "inherit",
	});
}

/** Snippet tests that run on their own. Contract tests need the skill's runtime harness. */
function snippetTests(dir: string): string[] {
	if (!existsSync(dir)) return [];
	const found: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = resolve(dir, entry.name);
		if (entry.isDirectory()) found.push(...snippetTests(path));
		else if (entry.name.endsWith(".test.ts") && !entry.name.endsWith(".contract.test.ts"))
			found.push(path);
	}
	return found;
}

function shippedSkillNames(files: readonly WrittenFile[]): string[] {
	return [
		...new Set(
			files
				.map((file) => /^skills\/([^/]+)\/SKILL.md$/.exec(file.path)?.[1])
				.filter((name): name is string => name !== undefined),
		),
	];
}

/** `releaseDir` holds the build and the receipt. It must be inside `skills/`. */
export async function releaseCheck(releaseDir = resolve(SKILLS_ROOT, ".release")): Promise<void> {
	const root = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8")) as {
		license?: unknown;
	};
	if (root.license !== "Apache-2.0")
		fail(resolve(REPO_ROOT, "package.json"), "root license must be Apache-2.0");
	for (const name of ["LICENSE", "NOTICE"]) {
		try {
			readFileSync(resolve(REPO_ROOT, name));
		} catch {
			fail(resolve(REPO_ROOT, name), "required licence file is missing");
		}
	}
	console.log("step 1: licence Apache-2.0, LICENSE and NOTICE exist");
	const status = git(["status", "--porcelain"]);
	if (status !== "") fail(REPO_ROOT, "git tree is not clean");
	const commit = git(["rev-parse", "HEAD"]);
	console.log(`step 2: clean tree at ${commit}`);
	console.log("step 3: build --mode release --out .release/dist");
	const lookup = publishedVersionSnapshot();
	const dist = resolve(releaseDir, "dist");
	const result = await build({
		mode: "release",
		out: dist,
		src: resolve(SKILLS_ROOT, "src"),
		manifest: resolve(SKILLS_ROOT, "manifest.json"),
		resolver: (requirement) => resolveRelease(requirement, lookup),
	});
	const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
	const names = shippedSkillNames(result.files);
	for (const which of ["lowest", "highest"] as const) {
		await checkInstalled(manifest, result.files, dist, which, which, lookup);
	}
	// The combined install needs SQLite-compatible companions. Also exercise the
	// older companion versions the same bundle supports without SQLite.
	if (
		result.resolutions.get("sharing-sqlite")?.resolved &&
		result.resolutions.get("sharing-postgres")?.resolved
	) {
		const out = resolve(releaseDir, "postgres-only");
		try {
			const postgres = await build({
				mode: "release",
				out,
				src: resolve(SKILLS_ROOT, "src"),
				manifest: resolve(SKILLS_ROOT, "manifest.json"),
				resolver: async ({ id }) =>
					(id !== "sharing-sqlite" && result.resolutions.get(id)) || { resolved: false },
			});
			await checkInstalled(manifest, postgres.files, out, "postgres-only", "lowest", lookup);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	}
	const plugins = commandOutput(["plugins@1.3.6", "discover", dist]);
	assertOnePlugin(plugins, names, dist);
	const listed = commandOutput(["skills@1.7.4", "add", dist, "--list"]);
	assertSkillList(listed, names, dist);
	const receipt = {
		commit,
		bundleVersion: manifest.bundle.version,
		files: hashArtifact(dist),
		resolved: Object.fromEntries(
			[...result.resolutions.entries()].flatMap(([id, resolution]) => {
				const requirement = manifest.requirements.find((item) => item.id === id);
				if (!requirement || !resolution.resolved || !resolution.lowest || !resolution.highest)
					return [];
				return [[requirement.package, { lowest: resolution.lowest, highest: resolution.highest }]];
			}),
		),
	};
	mkdirSync(releaseDir, { recursive: true });
	writeFileSync(resolve(releaseDir, "receipt.json"), `${JSON.stringify(receipt, null, "\t")}\n`);
}

async function checkInstalled(
	manifest: Manifest,
	files: readonly WrittenFile[],
	dist: string,
	label: string,
	which: "lowest" | "highest",
	lookup: PublishedVersionLookup,
): Promise<void> {
	const used = shippedRequirements(manifest, files);
	const names = shippedSkillNames(files);
	const dir = await installExact(label, used, which, lookup);
	try {
		const roots = new Map<string, string>();
		for (const requirement of used) {
			roots.set(
				requirement.package,
				packageRoot(Bun.resolveSync(requirement.package, dir), requirement.package),
			);
		}
		const index = indexFromPackages(used, roots);
		const publicNames = new Map<string, Set<string>>();
		for (const requirement of used) {
			const root = roots.get(requirement.package);
			if (root) publicNames.set(requirement.id, readPublicNames(root));
		}
		for (const file of files) {
			if (!file.path.endsWith(".md") || !file.path.startsWith("skills/")) continue;
			const skillName = /^skills\/([^/]+)\//.exec(file.path)?.[1];
			const skill = manifest.skills.find((item) => item.name === skillName);
			if (!skill) continue;
			const resolved = resolvedFor(skill, files, manifest);
			assertMentions(file.path, file.segments, skill.requires, resolved, used, index);
		}
		const assertions = collectMethodAssertions(files, manifest, used, publicNames);
		extractSnippets(dist, resolve(dir, ".snippets"));
		mkdirSync(resolve(dir, "tests"), { recursive: true });
		cpSync(
			resolve(SKILLS_ROOT, "tests/snippet-globals.d.ts"),
			resolve(dir, "tests/snippet-globals.d.ts"),
		);
		for (const name of names) {
			const file = `${name}.runtime.test.ts`;
			const from = resolve(SKILLS_ROOT, "tests", file);
			if (existsSync(from)) cpSync(from, resolve(dir, "tests", file));
		}
		compileInstalledProject(dir, assertions);
		execFileSync("bun", ["test", resolve(dir, "tests")], { cwd: dir, stdio: "inherit" });
		const snippets = snippetTests(resolve(dir, ".snippets"));
		if (snippets.length > 0)
			execFileSync("bun", ["test", ...snippets], { cwd: dir, stdio: "inherit" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function packageRoot(resolvedFile: string, packageName: string): string {
	let dir = dirname(resolvedFile);
	while (true) {
		const file = resolve(dir, "package.json");
		if (existsSync(file)) {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as { name?: unknown };
			if (parsed.name === packageName) return dir;
		}
		const parent = dirname(dir);
		if (parent === dir) fail(resolvedFile, "could not find the installed package root");
		dir = parent;
	}
}

function resolvedFor(
	skill: SkillSpec,
	files: readonly WrittenFile[],
	manifest: Manifest,
): string[] {
	const kept: string[] = [];
	for (const file of files) {
		if (!file.path.startsWith(`skills/${skill.name}/`)) continue;
		if (file.path.endsWith("/security-rules.md")) continue;
		for (const segment of file.segments) kept.push(...segment.ids);
	}
	return resolvedSet(manifest, skill.requires, kept);
}

if (import.meta.main) {
	try {
		await releaseCheck();
	} catch (error) {
		if (error instanceof BuildFailure) {
			console.error(`${error.file}: ${error.reason}`);
			process.exit(1);
		}
		throw error;
	}
}

export type { Resolution };
