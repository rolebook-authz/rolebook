import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { discoverReleasePackages, loadReleasePlan } from "./release-plan";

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
