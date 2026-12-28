import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
/**
 * Independent Changesets releases for the public packages.
 *
 * `@manypkg/get-packages` 3.1.0, which `@changesets/cli` 3.0.3 uses, keeps the workspace root out
 * of `packages`. The root package `@rolebook/core` is staged at `packages/core` for the planner and
 * mapped back to `.` before any patch is written. The staging tree is never published.
 */
import { applyReleasePlan } from "@changesets/apply-release-plan";
import { assembleReleasePlan } from "@changesets/assemble-release-plan";
import { readConfig } from "@changesets/config";
import { readChangesets } from "@changesets/read";
import type { NewChangeset, PackageJSON, ReleasePlan } from "@changesets/types";
import { getPackages } from "@manypkg/get-packages";
import { satisfies } from "semver";
import { missingPublicationFiles, publicationFileAllowed } from "./publication-files.js";
import { readmePinProblems } from "./readme-packages.js";

const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

type DependencyField = (typeof DEPENDENCY_FIELDS)[number];
type DependencyMap = Record<string, string>;

type Manifest = PackageJSON & {
	publishConfig?: { peerDependencies?: DependencyMap };
	repository?: { type?: string; url?: string; directory?: string };
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
	scripts?: Record<string, string>;
	files?: string[];
	workspaces?: string[];
};

export type DiscoveredPackage = {
	name: string;
	version: string;
	directory: string;
	private: boolean;
	manifest: Manifest;
};

export type StagingEntry = {
	name: string;
	from: string;
	staged: string;
};

export type PlannedRelease = {
	name: string;
	directory: string;
	type: "major" | "minor" | "patch" | "none";
	oldVersion: string;
	newVersion: string;
	explicit: boolean;
	initial: boolean;
	changesetIds: string[];
	peerUpdates: Record<string, string>;
};

export type ReleaseArtifact = {
	name: string;
	sha256: string;
	ranges: DependencyMap;
	file: string;
};

export type ReleaseDocument = {
	schemaVersion: 1;
	staged: boolean;
	seesRoot: boolean;
	releases: PlannedRelease[];
	refused?: string;
	sourceCommit?: string;
	patchSha256?: string;
	artifacts?: ReleaseArtifact[];
};

const repoRoot = join(import.meta.dir, "../..");
/** The root Core package, published from `.` rather than from `packages/`. */
const CORE_PACKAGE = "@rolebook/core";

function isRolebookPackage(name: string): boolean {
	return name.startsWith("@rolebook/");
}

function isPreReleaseLine(version: string): boolean {
	return version.startsWith("0.");
}

/** A workspace protocol range is rewritten to the current version when the tarball is packed. */
export function rangeCovers(range: string, version: string): boolean {
	if (range.startsWith("workspace:")) return true;
	return satisfies(version, range, { includePrerelease: true });
}

function readManifest(directory: string): Manifest {
	return JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as Manifest;
}

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);
}

function dependencyMap(manifest: Manifest, field: DependencyField): DependencyMap {
	const value = manifest[field];
	return value ? { ...value } : {};
}

function toDiscovered(root: string, directory: string, manifest: Manifest): DiscoveredPackage {
	if (!manifest.name || !manifest.version) {
		throw new Error(`release plan refused: ${directory}/package.json needs a name and version`);
	}
	return {
		name: manifest.name,
		version: manifest.version,
		directory: relative(root, directory) || ".",
		private: manifest.private === true,
		manifest,
	};
}

function enumeratePackages(root: string): DiscoveredPackage[] {
	const rootManifest = readManifest(root);
	const packages = [toDiscovered(root, root, rootManifest)];
	for (const pattern of rootManifest.workspaces ?? []) {
		// An explicit path names the workspace itself. Its build output can have manifests too.
		if (!pattern.endsWith("/*")) {
			const directory = join(root, pattern);
			packages.push(toDiscovered(root, directory, readManifest(directory)));
			continue;
		}
		const directory = join(root, pattern.slice(0, -2));
		if (!existsSync(directory)) continue;
		for (const entry of readdirSync(directory)) {
			const packageDir = join(directory, entry);
			if (!existsSync(join(packageDir, "package.json"))) continue;
			packages.push(toDiscovered(root, packageDir, readManifest(packageDir)));
		}
	}
	return packages;
}

export async function discoverReleasePackages(root: string): Promise<{
	packages: DiscoveredPackage[];
	seesRoot: boolean;
}> {
	const packages = enumeratePackages(root);
	const found = await getPackages(root);
	const cliNames = new Set(found.packages.map((pkg) => pkg.packageJson.name));
	const publishable = packages.filter((pkg) => !pkg.private);
	const seesRoot = publishable.every((pkg) => cliNames.has(pkg.name));
	const names = new Map<string, string>();
	for (const pkg of packages) {
		const previous = names.get(pkg.name);
		if (previous !== undefined) {
			throw new Error(
				`release plan refused: ${pkg.name} is declared in both ${previous} and ${pkg.directory}`,
			);
		}
		names.set(pkg.name, pkg.directory);
	}
	return { packages, seesRoot };
}

export function stagingLayout(
	packages: readonly DiscoveredPackage[],
	seesRoot: boolean,
): StagingEntry[] {
	const publishable = packages.filter((pkg) => !pkg.private);
	if (seesRoot) {
		return publishable.map((pkg) => ({
			name: pkg.name,
			from: pkg.directory,
			staged: pkg.directory,
		}));
	}
	const used = new Set<string>();
	const entries: StagingEntry[] = [];
	for (const pkg of publishable) {
		const slug = pkg.directory === "." ? "core" : pkg.directory.split("/").at(-1);
		if (!slug || used.has(slug)) {
			throw new Error(`release plan refused: ${pkg.name} has no unique staged directory`);
		}
		used.add(slug);
		entries.push({ name: pkg.name, from: pkg.directory, staged: `packages/${slug}` });
	}
	return entries;
}

export function assertRolebookIsVisible(
	names: ReadonlySet<string>,
	entries: readonly StagingEntry[],
): void {
	if (!names.has(CORE_PACKAGE) && entries.some((entry) => entry.name === CORE_PACKAGE)) {
		throw new Error(
			"release plan refused: staging did not put @rolebook/core where Changesets can see it",
		);
	}
}

export function originalDirectory(entries: readonly StagingEntry[], staged: string): string {
	const match = entries.find((entry) => entry.staged === staged);
	if (!match) throw new Error(`release plan refused: staged directory ${staged} is not mapped`);
	return match.from;
}

export async function stageReleaseWorkspace(
	source: string,
	dest: string,
): Promise<{
	entries: StagingEntry[];
	seesRoot: boolean;
}> {
	const discovered = await discoverReleasePackages(source);
	const entries = stagingLayout(discovered.packages, discovered.seesRoot);
	rmSync(dest, { recursive: true, force: true });
	mkdirSync(join(dest, "packages"), { recursive: true });
	const stagingRoot = {
		name: "rolebook-release-staging",
		private: true,
		version: "0.0.0",
		workspaces: ["packages/*"],
		packageManager: "bun@1.4.3",
	};
	writeJson(join(dest, "package.json"), discovered.seesRoot ? readManifest(source) : stagingRoot);
	if (!discovered.seesRoot) {
		writeFileSync(
			join(dest, "bun.lock"),
			`${JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: stagingRoot.name } } }, null, 2)}\n`,
		);
	} else if (existsSync(join(source, "bun.lock"))) {
		cpSync(join(source, "bun.lock"), join(dest, "bun.lock"));
	}
	for (const entry of entries) {
		const target = join(dest, entry.staged);
		mkdirSync(target, { recursive: true });
		cpSync(join(source, entry.from, "package.json"), join(target, "package.json"));
		// Changesets adds the new section to the changelog it finds here. Without the existing file
		// it starts a new one, and the release would drop every earlier section.
		const changelog = join(source, entry.from, "CHANGELOG.md");
		let changelogStat: ReturnType<typeof lstatSync> | undefined;
		try {
			changelogStat = lstatSync(changelog);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (changelogStat) {
			if (!changelogStat.isFile()) {
				const pathLabel = entry.from === "." ? "CHANGELOG.md" : `${entry.from}/CHANGELOG.md`;
				throw new Error(`release plan refused: ${pathLabel} must be a regular file`);
			}
			copyFileSync(changelog, join(target, "CHANGELOG.md"));
		}
	}
	const changesetSource = join(source, ".changeset");
	if (!existsSync(changesetSource)) throw new Error("release plan refused: .changeset is missing");
	cpSync(changesetSource, join(dest, ".changeset"), { recursive: true });
	const modules = join(repoRoot, "node_modules");
	if (existsSync(modules)) symlinkSync(modules, join(dest, "node_modules"));
	return { entries, seesRoot: discovered.seesRoot };
}

function quoteName(name: string): string {
	return JSON.stringify(name);
}

export function renderChangeset(
	releases: ReadonlyArray<{ name: string; type: string }>,
	summary: string,
): string {
	const lines = releases.map((release) => `${quoteName(release.name)}: ${release.type}`);
	return `---\n${lines.join("\n")}${lines.length > 0 ? "\n" : ""}---\n\n${summary.trim()}\n`;
}

export async function authorChangeset(
	root: string,
	input: {
		releases: ReadonlyArray<{ name: string; type: "major" | "minor" | "patch" | "none" }>;
		summary: string;
		empty?: boolean;
	},
): Promise<string> {
	const staged = join(tmpdir(), `rolebook-author-${Date.now()}`);
	const { entries } = await stageReleaseWorkspace(root, staged);
	try {
		const known = new Set(entries.map((entry) => entry.name));
		if (!input.empty) {
			for (const release of input.releases) {
				if (!known.has(release.name)) {
					throw new Error(
						`release plan refused: ${release.name} is not in the staged package inventory`,
					);
				}
			}
		}
		const file = `${createHash("sha256")
			.update(`${input.summary}\n${JSON.stringify(input.releases)}`)
			.digest("hex")
			.slice(0, 12)}.md`;
		const body = input.empty
			? renderChangeset([], input.summary)
			: renderChangeset(input.releases, input.summary);
		mkdirSync(join(root, ".changeset"), { recursive: true });
		const path = join(root, ".changeset", file);
		writeFileSync(path, body);
		return path;
	} finally {
		rmSync(staged, { recursive: true, force: true });
	}
}

function changesetReleases(changeset: NewChangeset): NewChangeset["releases"] {
	return changeset.releases;
}

export function splitInitialChangesets(changesets: readonly NewChangeset[]): {
	bumps: NewChangeset[];
	initial: Array<{ name: string; id: string; summary: string }>;
} {
	const bumps: NewChangeset[] = [];
	const initial: Array<{ name: string; id: string; summary: string }> = [];
	for (const changeset of changesets) {
		const kept = [];
		const marked = changeset.summary.trim().startsWith("initial:");
		for (const release of changesetReleases(changeset)) {
			if (marked && release.type !== "none") {
				throw new Error(
					`release plan refused: initial publication of ${release.name} cannot also bump it`,
				);
			}
			if (marked && release.type === "none") {
				initial.push({ name: release.name, id: changeset.id, summary: changeset.summary.trim() });
				continue;
			}
			if (release.type === "none") continue;
			kept.push(release);
		}
		if (kept.length > 0) bumps.push({ ...changeset, releases: kept });
	}
	return { bumps, initial };
}

export function reviewReleasePlan(
	releases: readonly PlannedRelease[],
	manifests: ReadonlyMap<string, Manifest>,
): void {
	const byName = new Map(releases.map((release) => [release.name, release]));
	const versionOf = (name: string) => byName.get(name)?.newVersion ?? manifests.get(name)?.version;

	for (const release of releases) {
		if (release.initial) {
			if (release.newVersion !== release.oldVersion) {
				throw new Error(
					`release plan refused: initial publication of ${release.name} must stay ${release.oldVersion}`,
				);
			}
			continue;
		}
		if (isPreReleaseLine(release.oldVersion) && release.type === "major") {
			throw new Error(
				`release plan refused: ${release.name} is 0.x, so a breaking change is a minor changeset`,
			);
		}
		if (
			!release.explicit &&
			isPreReleaseLine(release.oldVersion) &&
			!release.newVersion.startsWith("0.")
		) {
			throw new Error(
				`release plan refused: a dependency-only update promoted ${release.name} from ${release.oldVersion} to ${release.newVersion}`,
			);
		}
	}

	for (const release of releases) {
		if (release.initial || !isPreReleaseLine(release.oldVersion)) continue;
		if (release.type !== "minor" && release.type !== "major") continue;
		if (!release.explicit) continue;
		for (const [name, manifest] of manifests) {
			if (name === release.name) continue;
			const relations: DependencyMap = {
				...dependencyMap(manifest, "dependencies"),
				...dependencyMap(manifest, "optionalDependencies"),
				...dependencyMap(manifest, "peerDependencies"),
			};
			const range = relations[release.name];
			if (range === undefined || rangeCovers(range, release.newVersion)) continue;
			const dependent = byName.get(name);
			if (!dependent?.explicit || (dependent.type !== "minor" && dependent.type !== "major")) {
				throw new Error(
					`release plan refused: ${release.name} ${release.newVersion} needs an explicit minor changeset on ${name}`,
				);
			}
		}
	}

	for (const [name, manifest] of manifests) {
		const release = byName.get(name);
		for (const [dep, range] of Object.entries(dependencyMap(manifest, "peerDependencies"))) {
			if (!isRolebookPackage(dep)) continue;
			const next = versionOf(dep);
			if (next === undefined) continue;
			const updated = release?.peerUpdates[dep] ?? range;
			if (updated !== range && !range.startsWith("workspace:")) {
				if (!release?.explicit || (release.type !== "minor" && release.type !== "major")) {
					throw new Error(
						`release plan refused: ${name} peer ${dep} would move from ${range} to ${updated} without an explicit minor changeset`,
					);
				}
			}
			if (!range.startsWith("workspace:") && !rangeCovers(updated, next)) {
				throw new Error(`release plan refused: ${name} peer ${dep} ${updated} excludes ${next}`);
			}
		}
	}
}

function plannedFromChangesets(
	plan: ReleasePlan,
	entries: readonly StagingEntry[],
	initial: ReadonlyArray<{ name: string; id: string }>,
	manifests: ReadonlyMap<string, Manifest>,
): PlannedRelease[] {
	const directories = new Map(entries.map((entry) => [entry.name, entry.from]));
	const releases: PlannedRelease[] = [];
	for (const release of plan.releases) {
		if (release.type === "none" || !release.oldVersion || !release.newVersion) continue;
		const directory = directories.get(release.name);
		if (!directory) throw new Error(`release plan refused: ${release.name} is not mapped`);
		const manifest = manifests.get(release.name);
		const peerUpdates: Record<string, string> = {};
		if (
			manifest &&
			(release.type === "minor" || release.type === "major") &&
			release.changesets.length > 0
		) {
			for (const [dep, range] of Object.entries(dependencyMap(manifest, "peerDependencies"))) {
				const upstream = plan.releases.find((item) => item.name === dep);
				if (!upstream?.newVersion || range.startsWith("workspace:")) continue;
				// A package can adopt a new API inside an otherwise compatible peer range.
				// Apply its explicit publication floor when staging the simultaneous release.
				const published = manifest.publishConfig?.peerDependencies?.[dep];
				if (published && published !== range) peerUpdates[dep] = published;
				else if (!rangeCovers(range, upstream.newVersion))
					peerUpdates[dep] = `^${upstream.newVersion}`;
			}
		}
		releases.push({
			name: release.name,
			directory,
			type: release.type,
			oldVersion: release.oldVersion,
			newVersion: release.newVersion,
			explicit: release.changesets.length > 0,
			initial: false,
			changesetIds: [...release.changesets],
			peerUpdates,
		});
	}
	for (const item of initial) {
		if (releases.some((release) => release.name === item.name)) {
			throw new Error(
				`release plan refused: initial publication of ${item.name} is combined with a version bump`,
			);
		}
		const manifest = manifests.get(item.name);
		const directory = directories.get(item.name);
		if (!manifest || !directory) {
			throw new Error(`release plan refused: initial publication of ${item.name} is not mapped`);
		}
		releases.push({
			name: item.name,
			directory,
			type: "none",
			oldVersion: manifest.version,
			newVersion: manifest.version,
			explicit: true,
			initial: true,
			changesetIds: [item.id],
			peerUpdates: {},
		});
	}
	return releases;
}

export async function loadReleasePlan(source: string): Promise<{
	document: ReleaseDocument;
	entries: StagingEntry[];
	staging: string;
	bumps: NewChangeset[];
}> {
	const staging = join(tmpdir(), `rolebook-plan-${process.pid}-${Date.now()}`);
	try {
		const { entries, seesRoot } = await stageReleaseWorkspace(source, staging);
		const found = await getPackages(staging);
		const configResult = await readConfig(staging, found);
		if (!configResult.config) {
			throw new Error(`release plan refused: ${(configResult.errors ?? []).join("; ")}`);
		}
		const changesets = await readChangesets(staging);
		// Preparation consumes every changeset, including empty ones. Preserve
		// explicit deferrals in status and stop before generating any artifacts.
		const deferred = changesets
			.filter((c) => c.releases.length === 0 && c.summary.trim().startsWith("defer:"))
			.map((c) => `${c.id}: ${c.summary.trim()}`);
		const { bumps, initial } = splitInitialChangesets(changesets);
		const assembled = assembleReleasePlan(bumps, found, configResult.config, undefined);
		const manifests = new Map<string, Manifest>();
		for (const entry of entries) manifests.set(entry.name, readManifest(join(source, entry.from)));
		const releases = plannedFromChangesets(assembled, entries, initial, manifests);
		reviewReleasePlan(releases, manifests);
		assertRolebookIsVisible(new Set(found.packages.map((pkg) => pkg.packageJson.name)), entries);
		return {
			document: {
				schemaVersion: 1,
				staged: !seesRoot,
				seesRoot,
				releases,
				...(deferred.length ? { refused: deferred.join("\n") } : {}),
			},
			entries,
			staging,
			bumps,
		};
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		throw error;
	}
}

export function preserveWorkspaceRanges(original: Manifest, updated: Manifest): Manifest {
	const next = structuredClone(updated);
	for (const field of DEPENDENCY_FIELDS) {
		const source = original[field];
		const target = next[field];
		if (!source || !target) continue;
		for (const [name, range] of Object.entries(source)) {
			if (range.startsWith("workspace:") && target[name] !== undefined) target[name] = range;
		}
	}
	return next;
}

/** Keep the source manifest. Changesets may rewrite peer ranges for dependents that are not released. */
export function manifestForPlan(original: Manifest, planned: PlannedRelease | undefined): Manifest {
	const next = structuredClone(original);
	if (!planned || planned.initial) return next;
	next.version = planned.newVersion;
	const peers = next.peerDependencies;
	if (!peers) return next;
	for (const [name, range] of Object.entries(planned.peerUpdates)) {
		const current = peers[name];
		if (current === undefined || current.startsWith("workspace:")) continue;
		peers[name] = range;
		if (next.publishConfig?.peerDependencies) {
			delete next.publishConfig.peerDependencies[name];
			if (!Object.keys(next.publishConfig.peerDependencies).length)
				delete next.publishConfig.peerDependencies;
		}
	}
	return next;
}

export function assertMappedManifest(original: Manifest, updated: Manifest): void {
	if (original.repository?.directory !== updated.repository?.directory) {
		throw new Error(
			`release plan refused: ${original.name} repository.directory changed from ${original.repository?.directory} to ${updated.repository?.directory}`,
		);
	}
}

export function updateLockMetadata(
	lockText: string,
	directory: string,
	version: string | undefined,
): string {
	if (!version || directory === ".") return lockText;
	const key = `\n    ${JSON.stringify(directory)}: {`;
	const start = lockText.indexOf(key);
	if (start < 0) throw new Error(`bun.lock has no workspace ${directory}`);
	const next = lockText.indexOf('\n    "', start + key.length);
	const end = next === -1 ? lockText.length : next;
	const block = lockText.slice(start, end);
	const replaced = block.replace(/"version": "[^"]+"/, `"version": "${version}"`);
	if (replaced === block && !block.includes(`"version": "${version}"`)) {
		throw new Error(`bun.lock workspace ${directory} has no version to update`);
	}
	return `${lockText.slice(0, start)}${replaced}${lockText.slice(end)}`;
}

function syncPeerInLock(lockText: string, directory: string, peers: DependencyMap): string {
	const key = `\n    ${JSON.stringify(directory)}: {`;
	const start = lockText.indexOf(key);
	if (start < 0) return lockText;
	const next = lockText.indexOf('\n    "', start + key.length);
	const end = next === -1 ? lockText.length : next;
	let block = lockText.slice(start, end);
	const peerStart = block.indexOf('"peerDependencies": {');
	if (peerStart < 0) return lockText;
	const peerEnd = block.indexOf("\n      }", peerStart);
	if (peerEnd < 0) return lockText;
	let peerBlock = block.slice(peerStart, peerEnd);
	for (const [name, range] of Object.entries(peers)) {
		const pattern = new RegExp(`(${JSON.stringify(name)}:\\s*")[^"]+(")`);
		peerBlock = peerBlock.replace(pattern, `$1${range}$2`);
	}
	block = `${block.slice(0, peerStart)}${peerBlock}${block.slice(peerEnd)}`;
	return `${lockText.slice(0, start)}${block}${lockText.slice(end)}`;
}

function copyCommitTree(source: string, commit: string, dest: string): void {
	mkdirSync(dest, { recursive: true });
	const archive = execFileSync("git", ["archive", "--format=tar", commit], {
		cwd: source,
		maxBuffer: 128 * 1024 * 1024,
	});
	execFileSync("tar", ["-xf", "-", "-C", dest], { input: archive });
	// Strip any node_modules so `linkInstalledModules` always builds fresh workspace symlinks.
	const stripNodeModules = (dir: string) => {
		for (const entry of readdirSync(dir)) {
			const full = join(dir, entry);
			const stat = lstatSync(full);
			if (entry === "node_modules") {
				rmSync(full, { recursive: true, force: true });
			} else if (stat.isDirectory()) {
				stripNodeModules(full);
			}
		}
	};
	stripNodeModules(dest);
}

/**
 * Gives the copy its own module resolution. The root node_modules (third-party packages) is a link
 * to the source install. Each workspace's node_modules is rebuilt as links: a workspace package
 * resolves to its directory inside the copy, so a build reads the copy's freshly built dist and
 * never the source checkout's, and every other entry links to what the source install holds.
 */
export function linkInstalledModules(
	source: string,
	dest: string,
	packages: readonly DiscoveredPackage[],
): void {
	const workspaces = new Map(packages.map((pkg) => [pkg.name, pkg.directory]));
	const mirror = (from: string, to: string, scope: string | undefined) => {
		mkdirSync(to, { recursive: true });
		for (const entry of readdirSync(from)) {
			const path = join(from, entry);
			const target = join(to, entry);
			const stat = lstatSync(path);
			if (scope === undefined && entry.startsWith("@") && stat.isDirectory()) {
				mirror(path, target, entry);
				continue;
			}
			const workspace = workspaces.get(scope === undefined ? entry : `${scope}/${entry}`);
			if (workspace !== undefined) symlinkSync(relative(to, join(dest, workspace)), target);
			else if (stat.isSymbolicLink()) symlinkSync(readlinkSync(path), target);
			else symlinkSync(path, target);
		}
	};
	for (const pkg of packages) {
		const from = join(source, pkg.directory, "node_modules");
		const to = join(dest, pkg.directory, "node_modules");
		if (!existsSync(from) || existsSync(to)) continue;
		if (pkg.directory === ".") symlinkSync(from, to);
		else mirror(from, to, undefined);
	}
}

/**
 * Directories to build, dependencies first, so each released package builds against fresh output
 * of Core and of any unreleased workspace it depends on. The order comes from
 * `workspaces.ts plan --build-only`, the task graph behind `bun run workspaces` and `build:packages`.
 */
export function releaseBuildOrder(root: string, names: readonly string[]): string[] {
	// The copy links @rolebook/core straight to its own root, so the root freshness task is not needed.
	const planned = spawnSync(
		process.execPath,
		[
			join(root, ".github/scripts/workspaces.ts"),
			"plan",
			"--build-only",
			...names.flatMap((name) => ["--package", name]),
		],
		{ cwd: root, encoding: "utf8" },
	);
	if (planned.status !== 0) {
		throw new Error(`release plan refused: no workspace build order\n${planned.stderr}`);
	}
	const plan = JSON.parse(planned.stdout) as { tasks: Array<{ task: string; directory: string }> };
	return plan.tasks.filter((task) => task.task === "build").map((task) => task.directory);
}

/**
 * The CLI is a leaf whose generated projects also depend on packages outside
 * its build graph. Publish it after all co-released recipe dependencies, even
 * optional integrations such as Clerk and WorkOS.
 */
export function releasePackOrder<
	T extends Pick<PlannedRelease, "name" | "directory" | "type" | "oldVersion" | "peerUpdates">,
>(releases: readonly T[], buildOrder: readonly string[]): T[] {
	const rank = (release: T) =>
		release.name === "@rolebook/cli" ? buildOrder.length : buildOrder.indexOf(release.directory);
	const ordered = releases.slice().sort((left, right) => rank(left) - rank(right));
	// Publish widened peers while the old adapter is still latest. Never move
	// the adapter past a package that might already require the new major.
	const index = ordered.findIndex(
		(release) => release.name === "@rolebook/sharing-sqlite" && release.type === "major",
	);
	const sqlite = ordered[index];
	if (!sqlite) return ordered;
	for (const [i, next] of ordered.entries()) {
		if (i <= index) continue;
		const peer = next.peerUpdates[sqlite.name];
		if (next.name === "@rolebook/cli" || !peer || !rangeCovers(peer, sqlite.oldVersion)) break;
		ordered[i - 1] = next;
		ordered[i] = sqlite;
	}
	return ordered;
}

/** A diff git apply can use from the repository root. Paths stay relative to that root. */
export function gitDiff(from: string, to: string, label: string): string {
	const fromArg = existsSync(from) ? from : "/dev/null";
	const toArg = existsSync(to) ? to : "/dev/null";
	if (fromArg === "/dev/null" && toArg === "/dev/null") return "";
	const result = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--", fromArg, toArg], {
		encoding: "utf8",
	});
	if (result.error || result.signal || (result.status !== 0 && result.status !== 1)) {
		throw new Error(`release plan refused: git diff failed for ${label}`);
	}
	let text = result.stdout ?? "";
	if (fromArg !== "/dev/null") text = text.replaceAll(`a${fromArg}`, `a/${label}`);
	if (toArg !== "/dev/null") text = text.replaceAll(`b${toArg}`, `b/${label}`);
	return text;
}

export function assertPublishedRanges(
	name: string,
	published: Manifest,
	versions: ReadonlyMap<string, string>,
): DependencyMap {
	const ranges = {
		...dependencyMap(published, "dependencies"),
		...dependencyMap(published, "peerDependencies"),
	};
	for (const range of Object.values(ranges)) {
		if (range.startsWith("workspace:")) {
			throw new Error(`release plan refused: ${name} tarball still uses ${range}`);
		}
	}
	for (const [dep, range] of Object.entries(dependencyMap(published, "peerDependencies"))) {
		if (!isRolebookPackage(dep)) continue;
		const next = versions.get(dep);
		if (next && !rangeCovers(range, next)) {
			throw new Error(`release plan refused: packed ${name} peer ${dep} ${range} excludes ${next}`);
		}
	}
	return ranges;
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function run(command: string, args: string[], cwd: string): void {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed in ${cwd}\n${result.stdout}\n${result.stderr}`,
		);
	}
}

export async function prepareRelease(source: string, out: string): Promise<ReleaseDocument> {
	const output = resolve(out);
	const dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
		cwd: source,
		encoding: "utf8",
	}).trim();
	if (dirty.length > 0) {
		throw new Error(
			"release plan refused: working tree has uncommitted or untracked changes; commit or clean them so sourceCommit matches the packed artifacts",
		);
	}
	const sourceCommit = execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
		cwd: source,
		encoding: "utf8",
	}).trim();
	const baseline = join(tmpdir(), `rolebook-release-base-${process.pid}-${Date.now()}`);
	const copy = join(tmpdir(), `rolebook-release-copy-${process.pid}-${Date.now()}`);
	rmSync(baseline, { recursive: true, force: true });
	rmSync(copy, { recursive: true, force: true });
	let loadedStaging: string | undefined;
	try {
		copyCommitTree(source, sourceCommit, baseline);
		// Plan, read manifests, remove changesets, and generate the release patch entirely from
		// the archived `sourceCommit` tree so concurrent edits in `source` never enter artifacts.
		const loaded = await loadReleasePlan(baseline);
		loadedStaging = loaded.staging;
		if (loaded.document.refused)
			throw new Error(`release plan refused: ${loaded.document.refused}`);
		// Check the archived README against the versions the release record
		// will expose, before building or publishing any package.
		const projected = new Map(
			loaded.entries.map(
				({ name, from }) => [name, readManifest(join(baseline, from)).version] as const,
			),
		);
		for (const { name, newVersion } of loaded.document.releases) projected.set(name, newVersion);
		const pins = readmePinProblems(readFileSync(join(baseline, "README.md"), "utf8"), projected);
		if (pins.length) throw new Error(`release plan refused: README ${pins.join(", ")}`);
		if (loaded.document.releases.length === 0) {
			mkdirSync(output, { recursive: true });
			const document = { ...loaded.document, sourceCommit };
			writeJson(join(output, "release-plan.json"), document);
			return document;
		}
		const found = await getPackages(loaded.staging);
		const configResult = await readConfig(loaded.staging, found);
		if (!configResult.config)
			throw new Error("release plan refused: Changesets config did not load");
		const assembled = assembleReleasePlan(loaded.bumps, found, configResult.config, undefined);
		await applyReleasePlan(assembled, found, configResult.config);

		cpSync(baseline, copy, { recursive: true });
		linkInstalledModules(source, copy, enumeratePackages(copy));

		for (const entry of loaded.entries) {
			const stagedDir = join(loaded.staging, entry.staged);
			const original = readManifest(join(baseline, entry.from));
			const planned = loaded.document.releases.find((release) => release.name === entry.name);
			const updated = manifestForPlan(original, planned);
			assertMappedManifest(original, updated);
			writeJson(join(copy, entry.from, "package.json"), updated);
			const changelog = join(stagedDir, "CHANGELOG.md");
			if (planned && !planned.initial && existsSync(changelog)) {
				cpSync(changelog, join(copy, entry.from, "CHANGELOG.md"));
			}
		}
		for (const name of readdirSync(join(baseline, ".changeset"))) {
			if (!name.endsWith(".md") || name.toLowerCase() === "readme.md") continue;
			rmSync(join(copy, ".changeset", name), { force: true });
		}

		let lockText = readFileSync(join(copy, "bun.lock"), "utf8");
		for (const release of loaded.document.releases) {
			if (release.initial || release.newVersion === release.oldVersion) continue;
			lockText = updateLockMetadata(lockText, release.directory, release.newVersion);
			const manifest = readManifest(join(copy, release.directory));
			lockText = syncPeerInLock(
				lockText,
				release.directory,
				dependencyMap(manifest, "peerDependencies"),
			);
		}
		writeFileSync(join(copy, "bun.lock"), lockText);
		const check = join(copy, ".github/scripts/check-manifest-lock.ts");
		run(process.execPath, [check], copy);

		const packedDir = join(output, "tarballs");
		mkdirSync(packedDir, { recursive: true });
		const artifacts: ReleaseArtifact[] = [];
		const buildOrder = releaseBuildOrder(
			copy,
			loaded.document.releases.map((release) => release.name),
		);
		for (const directory of buildOrder)
			run(process.execPath, ["run", "build"], join(copy, directory));
		const packOrder = releasePackOrder(loaded.document.releases, buildOrder);
		for (const release of packOrder) {
			const directory = join(copy, release.directory);
			const before = new Set(existsSync(packedDir) ? readdirSync(packedDir) : []);
			run(process.execPath, ["pm", "pack", "--destination", packedDir], directory);
			const tarball = readdirSync(packedDir).find(
				(file) => file.endsWith(".tgz") && !before.has(file),
			);
			if (!tarball) throw new Error(`release plan refused: ${release.name} did not pack`);
			const files = execFileSync("tar", ["-tzf", join(packedDir, tarball)], { encoding: "utf8" })
				.trimEnd()
				.split("\n");
			for (const file of files) {
				if (
					!file.startsWith("package/") ||
					!publicationFileAllowed(release.directory, file.slice("package/".length))
				)
					throw new Error(`release plan refused: ${file} must not be published`);
			}
			const contents = files.map((file) => file.slice("package/".length));
			for (const required of missingPublicationFiles(release.directory, contents))
				throw new Error(
					`release plan refused: ${required} is missing from the ${release.name} tarball`,
				);
			const listed = spawnSync("tar", ["-xOf", join(packedDir, tarball), "package/package.json"], {
				encoding: "utf8",
			});
			if (listed.status !== 0)
				throw new Error(`release plan refused: ${release.name} tarball has no manifest`);
			const published = JSON.parse(listed.stdout) as Manifest;
			const versions = new Map(
				loaded.entries.map((entry) => {
					const planned = loaded.document.releases.find((item) => item.name === entry.name);
					const current = readManifest(join(copy, entry.from));
					return [entry.name, planned?.newVersion ?? current.version] as const;
				}),
			);
			const ranges = assertPublishedRanges(release.name, published, versions);
			artifacts.push({
				name: release.name,
				sha256: sha256(join(packedDir, tarball)),
				ranges,
				file: join("tarballs", tarball),
			});
		}

		mkdirSync(output, { recursive: true });
		const patchParts = [
			gitDiff(join(baseline, "bun.lock"), join(copy, "bun.lock"), "bun.lock"),
			gitDiff(join(baseline, ".changeset"), join(copy, ".changeset"), ".changeset"),
		];
		for (const entry of loaded.entries) {
			const manifestLabel = join(entry.from, "package.json");
			const changelogLabel = join(entry.from, "CHANGELOG.md");
			patchParts.push(
				gitDiff(
					join(baseline, entry.from, "package.json"),
					join(copy, entry.from, "package.json"),
					manifestLabel,
				),
				gitDiff(
					join(baseline, entry.from, "CHANGELOG.md"),
					join(copy, entry.from, "CHANGELOG.md"),
					changelogLabel,
				),
			);
		}
		const patch = patchParts.filter((part) => part.length > 0).join("\n");
		writeFileSync(join(output, "release.patch"), patch);
		const document = {
			...loaded.document,
			sourceCommit,
			patchSha256: createHash("sha256").update(patch).digest("hex"),
			artifacts,
		};
		writeJson(join(output, "release-plan.json"), document);
		return document;
	} finally {
		rmSync(baseline, { recursive: true, force: true });
		rmSync(copy, { recursive: true, force: true });
		if (loadedStaging) rmSync(loadedStaging, { recursive: true, force: true });
	}
}
