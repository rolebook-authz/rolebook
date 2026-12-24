import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { minVersion } from "semver";
import {
	discoverReleasePackages,
	loadReleasePlan,
	type PlannedRelease,
	rangeCovers,
} from "./release-plan";

const SHA_RE = /^[a-f0-9]{40}$/;
const CHANGESET_FILE_RE = /^\.changeset\/(?!README\.md$)[^/]+\.md$/;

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

export async function checkChangesets(
	options: ChangesetCheckOptions,
): Promise<ChangesetCheckResult> {
	if (!SHA_RE.test(options.baseSha)) {
		throw new Error(`changeset check refused: invalid base SHA "${options.baseSha}"`);
	}

	const loaded = await loadReleasePlan(options.repoRoot);
	const plannedReleases = loaded.document.releases.map((release) => release.name);
	rmSync(loaded.staging, { recursive: true, force: true });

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

	const { packages } = await discoverReleasePackages(options.repoRoot);
	const affectedPackages = findAffectedPublishedPackages(changedFiles, packages);

	if (affectedPackages.length === 0) {
		return {
			ok: true,
			reason: "no-published-package-changes",
			affectedPackages,
			changesetFiles: addedOrModifiedChangesets,
			plannedReleases,
		};
	}

	if (addedOrModifiedChangesets.length > 0) {
		return {
			ok: true,
			reason: "changeset-present",
			affectedPackages,
			changesetFiles: addedOrModifiedChangesets,
			plannedReleases,
		};
	}

	if (deletedChangesets.length > 0) {
		return {
			ok: true,
			reason: "release-consumption",
			affectedPackages,
			changesetFiles: deletedChangesets,
			plannedReleases,
		};
	}

	const examplePkg = affectedPackages[0];
	throw new Error(
		[
			`changeset check failed: published package changes require a changeset for: ${affectedPackages.join(", ")}`,
			"Add one with:",
			`  bun run changeset -- --package ${examplePkg} --type patch --summary "Describe the change"`,
			"Or record an intentional no-release change with:",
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
