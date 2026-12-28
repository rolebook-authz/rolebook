import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readChangesets } from "@changesets/read";
import type { NewChangeset } from "@changesets/types";
import { gt, gte, inc, minVersion } from "semver";
import {
	type DiscoveredPackage,
	discoverReleasePackages,
	loadReleasePlan,
	type PlannedRelease,
	rangeCovers,
	type ReleaseDocument,
} from "./release-plan";

const SHA_RE = /^[a-f0-9]{40}$/;
// A release record writes the new Core version into this unpublished fixture.
const CORE_VERSION_PIN = "packages/sharing-testkit/fixtures/decision-contract-v1/manifest.json";
const CHANGESET_FILE_RE = /^\.changeset\/(?!README\.md$)[^/]+\.md$/i;

export type ChangesetCheckResult = {
	ok: true;
	reason: "no-published-package-changes" | "changeset-present" | "release-consumption";
	affectedPackages: string[];
	changesetFiles: string[];
	plannedReleases: string[];
};

export type ChangesetCheckOptions = {
	repoRoot: string;
	baseSha: string;
	changedFiles?: readonly string[];
	addedOrModifiedChangesets?: readonly string[];
	deletedChangesets?: readonly string[];
	/** Receives the plan before it is checked, so reviewers also see one that a check refuses. */
	onPlan?: (document: ReleaseDocument, packages: readonly DiscoveredPackage[]) => void;
};

export function parseChangesetCheckArgs(argv: readonly string[]): { baseSha: string } {
	const index = argv.indexOf("--base");
	const baseSha = index === -1 ? "" : (argv[index + 1] ?? "");
	if (!SHA_RE.test(baseSha)) {
		throw new Error("Usage: bun .github/scripts/changeset-check-cli.ts --base <40-char-base-sha>");
	}
	return { baseSha };
}

export function gitChangedPaths(
	repoRoot: string,
	baseSha: string,
	extraArgs: readonly string[] = [],
): string[] {
	const out = execFileSync(
		"git",
		["diff", "--no-renames", "--name-only", "-z", ...extraArgs, `${baseSha}...HEAD`, "--"],
		{ cwd: repoRoot, encoding: "utf8" },
	);
	return out.split("\0").filter(Boolean);
}

export function isChangesetMarkdown(path: string): boolean {
	return CHANGESET_FILE_RE.test(path);
}

function isPackageTestPath(relPath: string): boolean {
	return (
		relPath.startsWith("tests/") ||
		relPath.includes("/tests/") ||
		relPath.endsWith(".test.ts") ||
		relPath.endsWith(".spec.ts")
	);
}

export function findAffectedPublishedPackages(
	changedFiles: readonly string[],
	packages: ReadonlyArray<{ name: string; directory: string; private: boolean }>,
): string[] {
	const publishable = packages.filter((pkg) => !pkg.private);
	const affected = new Set<string>();
	for (const file of changedFiles) {
		for (const pkg of publishable) {
			if (pkg.directory === ".") {
				if (file === "package.json" || file === "tsconfig.build.json" || file.startsWith("src/")) {
					affected.add(pkg.name);
				}
				continue;
			}
			const prefix = `${pkg.directory}/`;
			if (!file.startsWith(prefix)) continue;
			const rel = file.slice(prefix.length);
			if (!isPackageTestPath(rel)) affected.add(pkg.name);
		}
	}
	return [...affected].sort();
}

/** Reads files of the commit this change starts from, the one `gitChangedPaths` compares with. */
function baseReader(repoRoot: string, baseSha: string): (path: string) => string | undefined {
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" });
	const commit = git("merge-base", baseSha, "HEAD").trim();
	return (path) =>
		git("ls-tree", "--name-only", commit, "--", path).trim() === ""
			? undefined
			: git("show", `${commit}:${path}`);
}

/**
 * Parses one changeset file. The reader skips some file names, such as those that start with a dot,
 * and no release would ever consume such a file.
 */
async function parseChangeset(path: string, text: string): Promise<NewChangeset> {
	const root = mkdtempSync(join(tmpdir(), "rolebook-changesets-"));
	try {
		mkdirSync(join(root, ".changeset"));
		writeFileSync(join(root, path), text);
		const [changeset, ...others] = await readChangesets(root);
		if (!changeset || others.length > 0)
			throw new Error(
				[
					`changeset check failed: ${path} is not read as a changeset because of its name.`,
					"Use a name that `bun run changeset` writes, such as .changeset/fix-sharing.md.",
				].join("\n"),
			);
		return changeset;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

type PackageVersion = { base: string | undefined; current: string };

/** The packages an inventory records as published, by name. */
function publishedVersions(inventory: string | undefined): Map<string, string> {
	const { packages = [] } = JSON.parse(inventory ?? "{}") as {
		packages?: Array<{ name: string; latestPublished?: string | null }>;
	};
	return new Map(
		packages.flatMap(({ name, latestPublished }) =>
			latestPublished ? [[name, latestPublished] as const] : [],
		),
	);
}

/**
 * The packages this change releases, after refusing any deleted changeset that no release consumed.
 * A release bumps each package a changeset names by at least the bump it asks for, or publishes it
 * for the first time, and records the new version in the inventory. A changeset without either is
 * only deleted with a release: the plan skips a `none` entry unless the note is marked `initial:`.
 */
async function consumedReleases(
	repoRoot: string,
	baseSha: string,
	deleted: readonly string[],
	packages: ReadonlyArray<{ name: string; directory: string; version: string }>,
): Promise<Set<string>> {
	const atBase = baseReader(repoRoot, baseSha);
	const versions = new Map<string, PackageVersion>();
	for (const { name, directory, version } of packages) {
		const manifest = atBase(join(directory, "package.json"));
		const base = manifest && (JSON.parse(manifest) as PackageManifest);
		versions.set(name, {
			base: base && base.name === name ? base.version : undefined,
			current: version,
		});
	}
	const inventoryPath = ".github/ci/release-inventory.json";
	const publishedBefore = publishedVersions(atBase(inventoryPath));
	const publishedNow = publishedVersions(
		existsSync(join(repoRoot, inventoryPath))
			? readFileSync(join(repoRoot, inventoryPath), "utf8")
			: undefined,
	);
	const isRecorded = (name: string, version: string) =>
		publishedNow.get(name) === version && publishedBefore.get(name) !== version;
	const released = new Set(
		[...versions]
			.filter(
				([name, { base, current }]) =>
					isRecorded(name, current) &&
					(!publishedBefore.has(name) || (base !== undefined && gt(current, base))),
			)
			.map(([name]) => name),
	);

	const problems: string[] = [];
	for (const path of deleted) {
		const { id, releases: noted, summary } = await parseChangeset(path, atBase(path) ?? "");
		const initial = summary.trim().startsWith("initial:");
		const releases = noted.filter(({ type }) => type !== "none" || initial);
		if (releases.length === 0 && released.size === 0)
			problems.push(`${id}.md: nothing is released`);
		for (const { name, type } of releases) {
			const { base, current } = versions.get(name) ?? {};
			const minimum = type === "none" ? base : base && inc(base, type);
			if (!released.has(name) || !current || !minimum || !gte(current, minimum))
				problems.push(`${id}.md: ${name} has no ${type === "none" ? "" : `${type} `}release`);
		}
	}
	if (problems.length > 0)
		throw new Error(
			[
				"changeset check failed: a pending changeset was deleted without the release that consumes it:",
				...problems.map((problem) => `  ${problem}`),
				"Restore the file. To withdraw or replace a note, edit it in place. An intentional no-release",
				"note is a changeset without packages.",
			].join("\n"),
		);
	return released;
}

/**
 * The packages the added and edited changesets cover, or `undefined` when an added empty one records
 * that the whole change releases nothing. Emptying a pending changeset withdraws only that note, so
 * it covers the packages the note named at the base.
 */
async function coveredPackages(
	repoRoot: string,
	baseSha: string,
	paths: readonly string[],
): Promise<Set<string> | undefined> {
	const covered = new Set<string>();
	let releasesNothing = false;
	for (const path of paths) {
		const text = readFileSync(join(repoRoot, path), "utf8");
		let { releases } = await parseChangeset(path, text);
		if (releases.length === 0) {
			const before = baseReader(repoRoot, baseSha)(path);
			if (before === undefined) releasesNothing = true;
			else ({ releases } = await parseChangeset(path, before));
		}
		for (const { name } of releases) covered.add(name);
	}
	return releasesNothing ? undefined : covered;
}

export async function checkChangesets(
	options: ChangesetCheckOptions,
): Promise<ChangesetCheckResult> {
	if (!SHA_RE.test(options.baseSha)) {
		throw new Error(`changeset check refused: invalid base SHA "${options.baseSha}"`);
	}

	const loaded = await loadReleasePlan(options.repoRoot);
	const plannedReleases = loaded.document.releases.map((release) => release.name);
	rmSync(loaded.staging, { recursive: true, force: true });
	const { packages } = await discoverReleasePackages(options.repoRoot);
	options.onPlan?.(loaded.document, packages);

	validatePlannedReleaseCompatibility(options.repoRoot, loaded.document.releases);

	const changedFiles = options.changedFiles ?? gitChangedPaths(options.repoRoot, options.baseSha);
	const addedOrModifiedChangesets = (
		options.addedOrModifiedChangesets ??
		gitChangedPaths(options.repoRoot, options.baseSha, ["--diff-filter=AM"])
	).filter(isChangesetMarkdown);
	const deletedChangesets = (
		options.deletedChangesets ??
		gitChangedPaths(options.repoRoot, options.baseSha, ["--diff-filter=D"])
	).filter(isChangesetMarkdown);

	const released =
		deletedChangesets.length > 0
			? await consumedReleases(options.repoRoot, options.baseSha, deletedChangesets, packages)
			: new Set<string>();
	const affectedPackages = findAffectedPublishedPackages(
		changedFiles.filter((file) => file !== CORE_VERSION_PIN || !released.has("@rolebook/core")),
		packages,
	);

	// Also without a package change: a file that is not a changeset must not reach the base branch.
	const covered = await coveredPackages(
		options.repoRoot,
		options.baseSha,
		addedOrModifiedChangesets,
	);

	if (affectedPackages.length === 0) {
		return {
			ok: true,
			reason: "no-published-package-changes",
			affectedPackages,
			changesetFiles: addedOrModifiedChangesets,
			plannedReleases,
		};
	}

	const uncovered =
		covered === undefined
			? []
			: affectedPackages.filter((name) => !covered.has(name) && !released.has(name));

	if (uncovered.length === 0) {
		const present = addedOrModifiedChangesets.length > 0;
		return {
			ok: true,
			reason: present ? "changeset-present" : "release-consumption",
			affectedPackages,
			changesetFiles: present ? addedOrModifiedChangesets : deletedChangesets,
			plannedReleases,
		};
	}

	const examplePkg = uncovered[0];
	throw new Error(
		[
			`changeset check failed: published package changes require a changeset for: ${uncovered.join(", ")}`,
			"Add one with:",
			`  bun run changeset -- --package ${examplePkg} --type patch --summary "Describe the change"`,
			"Or record that the whole change releases nothing with a new empty changeset:",
			'  bun run changeset -- --empty --summary "Why no package release is needed"',
		].join("\n"),
	);
}

type PackageManifest = {
	name: string;
	version: string;
	peerDependencies?: Record<string, string>;
	publishConfig?: { peerDependencies?: Record<string, string> };
};

type CliRecipesData = {
	packageRanges: Readonly<Record<string, string>>;
	sqlitePackageRanges: Readonly<Record<string, string>>;
	recipes: ReadonlyArray<{ db: "postgres" | "sqlite"; names: readonly string[] }>;
};

// Load packages/cli/src/recipes.ts out-of-process so root test coverage does not pull in CLI sources.
function loadCliRecipes(repoRoot: string, recipesPath: string): CliRecipesData {
	const script = `
const mod = await import(process.env.ROLEBOOK_RECIPES_URL);
const recipes = [];
for (const auth of ["better-auth", "clerk", "workos", "custom"])
	for (const db of ["postgres", "sqlite"])
		for (const react of [false, true])
			for (const adapterTests of [false, true]) {
				const { dependencies, devDependencies } = mod.recipePackages({
					mode: "sharing",
					framework: "hono",
					packageManager: "npm",
					auth,
					db,
					react,
					adapterTests,
				});
				recipes.push({
					db,
					names: [...dependencies, ...devDependencies].filter((name) =>
						name.startsWith("@rolebook/"),
					),
				});
			}
console.log(JSON.stringify({
	packageRanges: mod.PACKAGE_RANGES,
	sqlitePackageRanges: mod.SQLITE_PACKAGE_RANGES,
	recipes,
}));
`;
	const output = execFileSync("bun", ["-e", script], {
		cwd: repoRoot,
		encoding: "utf8",
		env: { ...process.env, ROLEBOOK_RECIPES_URL: pathToFileURL(recipesPath).href },
	});
	return JSON.parse(output) as CliRecipesData;
}

export function validatePlannedReleaseCompatibility(
	repoRoot: string,
	releases: readonly PlannedRelease[],
): void {
	const problems: string[] = [];
	const planned = new Map(releases.map((release) => [release.name, release]));
	const released = new Map<string, { version: string; peers: Record<string, string> }>();
	const packagesDir = join(repoRoot, "packages");
	if (existsSync(packagesDir)) {
		for (const entry of readdirSync(packagesDir)) {
			const manifestPath = join(packagesDir, entry, "package.json");
			if (!existsSync(manifestPath)) continue;
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PackageManifest;
			const release = planned.get(manifest.name);
			released.set(manifest.name, {
				version: release?.newVersion ?? manifest.version,
				peers: {
					...manifest.peerDependencies,
					...manifest.publishConfig?.peerDependencies,
					...release?.peerUpdates,
				},
			});
		}
	}
	const coreManifestPath = join(repoRoot, "package.json");
	if (existsSync(coreManifestPath)) {
		const core = JSON.parse(readFileSync(coreManifestPath, "utf8")) as PackageManifest;
		released.set("@rolebook/core", {
			version: planned.get("@rolebook/core")?.newVersion ?? core.version,
			peers: {},
		});
	}

	// 1. Validate workspace/planned versions against skills/manifest.json requirements.
	const skillsManifestPath = join(repoRoot, "skills/manifest.json");
	if (existsSync(skillsManifestPath)) {
		const skillsManifest = JSON.parse(readFileSync(skillsManifestPath, "utf8")) as {
			requirements?: Record<string, { package: string; range: string; sqliteRange?: string }>;
		};
		for (const requirement of Object.values(skillsManifest.requirements ?? {})) {
			const target = released.get(requirement.package);
			if (target === undefined) {
				problems.push(`skills/manifest.json: ${requirement.package} is not in this repository`);
				continue;
			}
			if (!rangeCovers(requirement.range, target.version)) {
				problems.push(
					`skills/manifest.json: ${requirement.package} version ${target.version} does not satisfy ${requirement.range}`,
				);
			}
			if (requirement.sqliteRange && !rangeCovers(requirement.sqliteRange, target.version)) {
				problems.push(
					`skills/manifest.json: ${requirement.package} version ${target.version} does not satisfy sqliteRange ${requirement.sqliteRange}`,
				);
			}
		}
	}

	// 2. Validate planned versions and peerUpdates against packages/cli init recipes.
	const recipesPath = join(repoRoot, "packages/cli/src/recipes.ts");
	const inventoryPath = join(repoRoot, ".github/ci/release-inventory.json");
	if (existsSync(recipesPath) && existsSync(inventoryPath)) {
		const cli = loadCliRecipes(repoRoot, recipesPath);
		const inventory = JSON.parse(readFileSync(inventoryPath, "utf8")) as {
			packages?: Array<{ name: string; latestPublished?: string }>;
		};
		const published = new Map(
			(inventory.packages ?? []).map((entry) => [entry.name, entry.latestPublished]),
		);
		const candidatesFor = (ranges: Readonly<Record<string, string>>) => {
			const result: Record<string, string[]> = {};
			for (const [name, range] of Object.entries(ranges)) {
				const minimum = minVersion(range);
				const versions = minimum ? [minimum.version] : [];
				const latest = published.get(name);
				if (latest && rangeCovers(range, latest)) versions.push(latest);
				result[name] = versions;
			}
			return result;
		};
		const candidates = {
			sqlite: candidatesFor(cli.sqlitePackageRanges),
			postgres: candidatesFor(cli.packageRanges),
		};
		for (const { db, names } of cli.recipes) {
			for (const name of names) {
				const range = (db === "sqlite" ? cli.sqlitePackageRanges : cli.packageRanges)[name];
				const target = released.get(name);
				if (target === undefined) {
					problems.push(`packages/cli recipes: ${name} is not in this repository`);
					continue;
				}
				if (typeof range !== "string" || !rangeCovers(range, target.version)) {
					problems.push(
						`packages/cli recipes: ${name} ${range ?? "<missing>"} does not cover the planned ${target.version}`,
					);
				}
				for (const [peer, peerRange] of Object.entries(target.peers)) {
					if (!names.includes(peer)) continue;
					const installed = released.get(peer)?.version;
					const versions = new Set([
						...(installed ? [installed] : []),
						...(candidates[db][peer] ?? []),
					]);
					for (const version of versions) {
						if (!rangeCovers(peerRange, version)) {
							problems.push(
								`packages/cli recipes: ${name}@${target.version} needs ${peer} ${peerRange}, but the recipe allows ${version}`,
							);
						}
					}
				}
			}
		}
	}

	// 3. Validate @rolebook/query-postgres Core peer has an explicit planned bump when needed.
	const queryManifestPath = join(repoRoot, "packages/query-postgres/package.json");
	if (existsSync(coreManifestPath) && existsSync(queryManifestPath)) {
		const core = JSON.parse(readFileSync(coreManifestPath, "utf8")) as PackageManifest;
		const query = JSON.parse(readFileSync(queryManifestPath, "utf8")) as PackageManifest;
		const range = query.peerDependencies?.["@rolebook/core"];
		if (typeof range === "string" && !rangeCovers(range, core.version)) {
			const bump = releases.find((release) => release.name === "@rolebook/core");
			if (
				!bump?.explicit ||
				bump.oldVersion !== core.version ||
				!rangeCovers(range, bump.newVersion)
			) {
				problems.push("Missing planned Core peer for @rolebook/query-postgres");
			}
		}
	}

	if (problems.length > 0) {
		throw new Error(
			[
				"changeset check failed:",
				...[...new Set(problems)].map((problem) => `  - ${problem}`),
			].join("\n"),
		);
	}
}
