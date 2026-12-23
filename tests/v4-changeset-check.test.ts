import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	checkChangesets,
	findAffectedPublishedPackages,
	gitChangedPaths,
	isChangesetMarkdown,
	parseChangesetCheckArgs,
	validatePlannedReleaseCompatibility,
} from "../.github/scripts/changeset-check";

const repoRoot = join(import.meta.dir, "..");
const changesetConfig = readFileSync(join(repoRoot, ".changeset/config.json"), "utf8");
const VALID_SHA = "a".repeat(40);

function writeFile(root: string, rel: string, content: string): void {
	const full = join(root, rel);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content);
}

function initFixtureRepo(): { dir: string; baseSha: string } {
	const dir = mkdtempSync(join(tmpdir(), "rolebook-changeset-check-"));
	writeFile(
		dir,
		"package.json",
		JSON.stringify(
			{
				name: "@rolebook/core",
				version: "1.0.0",
				workspaces: ["packages/*", "skills"],
			},
			null,
			2,
		),
	);
	writeFile(dir, "src/index.ts", "export const ok = true;\n");
	writeFile(
		dir,
		"packages/sharing/package.json",
		JSON.stringify({ name: "@rolebook/sharing", version: "1.0.0" }, null, 2),
	);
	writeFile(dir, "packages/sharing/src/index.ts", "export const sharing = true;\n");
	writeFile(
		dir,
		"skills/package.json",
		JSON.stringify({ name: "@rolebook/skills-bundle", version: "1.0.0", private: true }, null, 2),
	);
	writeFile(dir, ".changeset/config.json", changesetConfig);
	writeFile(dir, ".changeset/README.md", "# Changesets\n");

	const git = (args: string[]) =>
		execFileSync("git", args, {
			cwd: dir,
			encoding: "utf8",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Test",
				GIT_AUTHOR_EMAIL: "test@example.com",
				GIT_COMMITTER_NAME: "Test",
				GIT_COMMITTER_EMAIL: "test@example.com",
			},
		}).trim();

	git(["init", "-b", "main"]);
	git(["add", "."]);
	git(["commit", "-m", "base"]);
	const baseSha = git(["rev-parse", "HEAD"]);
	return { dir, baseSha };
}

describe("PR-base changeset check", () => {
	test("parseChangesetCheckArgs validates --base 40-char SHA", () => {
		expect(parseChangesetCheckArgs(["--base", VALID_SHA])).toEqual({ baseSha: VALID_SHA });
		expect(() => parseChangesetCheckArgs([])).toThrow(/Usage:/);
		expect(() => parseChangesetCheckArgs(["--base"])).toThrow(/Usage:/);
		expect(() => parseChangesetCheckArgs(["--base", "not-a-sha"])).toThrow(/Usage:/);
	});

	test("isChangesetMarkdown matches only .changeset/*.md except README.md", () => {
		expect(isChangesetMarkdown(".changeset/fix-core.md")).toBe(true);
		expect(isChangesetMarkdown(".changeset/README.md")).toBe(false);
		expect(isChangesetMarkdown(".changeset/config.json")).toBe(false);
		expect(isChangesetMarkdown(".changeset/nested/file.md")).toBe(false);
		expect(isChangesetMarkdown("docs/README.md")).toBe(false);
	});

	test("findAffectedPublishedPackages tracks published sources and skips private/tests/docs", () => {
		const packages = [
			{ name: "@rolebook/core", directory: ".", private: false },
			{ name: "@rolebook/sharing", directory: "packages/sharing", private: false },
			{ name: "@rolebook/skills-bundle", directory: "skills", private: true },
		];

		expect(
			findAffectedPublishedPackages(
				[
					"README.md",
					"docs/RELEASING.md",
					".github/workflows/ci.yml",
					"skills/src/index.ts",
					"tests/v4-core.test.ts",
					"packages/sharing/tests/a.test.ts",
					"packages/sharing/src/sub/tests/b.ts",
					"packages/sharing/src/foo.test.ts",
					"packages/sharing/src/bar.spec.ts",
				],
				packages,
			),
		).toEqual([]);

		expect(
			findAffectedPublishedPackages(
				["src/evaluator.ts", "packages/sharing/src/engine.ts"],
				packages,
			),
		).toEqual(["@rolebook/core", "@rolebook/sharing"]);

		expect(findAffectedPublishedPackages(["package.json"], packages)).toEqual(["@rolebook/core"]);
		expect(findAffectedPublishedPackages(["tsconfig.build.json"], packages)).toEqual([
			"@rolebook/core",
		]);
	});

	test("checkChangesets rejects invalid base SHA", async () => {
		await expect(checkChangesets({ repoRoot, baseSha: "bad" })).rejects.toThrow(/invalid base SHA/);
	});

	test("checkChangesets passes for non-package changes, added changesets, empty changesets, and release consumption, and fails when missing", async () => {
		const { dir, baseSha } = initFixtureRepo();
		try {
			const git = (args: string[]) =>
				execFileSync("git", args, {
					cwd: dir,
					encoding: "utf8",
					env: {
						...process.env,
						GIT_AUTHOR_NAME: "Test",
						GIT_AUTHOR_EMAIL: "test@example.com",
						GIT_COMMITTER_NAME: "Test",
						GIT_COMMITTER_EMAIL: "test@example.com",
					},
				}).trim();

			// 1. Docs-only change passes without any changeset.
			writeFile(dir, "docs/guide.md", "# Guide\n");
			git(["add", "docs/guide.md"]);
			git(["commit", "-m", "docs"]);
			expect(gitChangedPaths(dir, baseSha)).toEqual(["docs/guide.md"]);
			const docsOnly = await checkChangesets({ repoRoot: dir, baseSha });
			expect(docsOnly).toEqual({
				ok: true,
				reason: "no-published-package-changes",
				affectedPackages: [],
				changesetFiles: [],
				plannedReleases: [],
			});

			// 2. Modifying published package without a changeset fails with guidance.
			writeFile(dir, "packages/sharing/src/index.ts", "export const sharing = 2;\n");
			git(["add", "packages/sharing/src/index.ts"]);
			git(["commit", "-m", "sharing change"]);
			await expect(checkChangesets({ repoRoot: dir, baseSha })).rejects.toThrow(
				/published package changes require a changeset for: @rolebook\/sharing/,
			);

			// 3. Adding an empty changeset satisfies the check intentionally.
			writeFile(dir, ".changeset/internal-refactor.md", "---\n---\n\nInternal refactor only.\n");
			git(["add", ".changeset/internal-refactor.md"]);
			git(["commit", "-m", "empty changeset"]);
			const withEmpty = await checkChangesets({ repoRoot: dir, baseSha });
			expect(withEmpty).toEqual({
				ok: true,
				reason: "changeset-present",
				affectedPackages: ["@rolebook/sharing"],
				changesetFiles: [".changeset/internal-refactor.md"],
				plannedReleases: [],
			});

			// 4. Adding a real package changeset validates through loadReleasePlan and passes.
			writeFile(
				dir,
				".changeset/sharing-patch.md",
				'---\n"@rolebook/sharing": patch\n---\n\nFix sharing behavior.\n',
			);
			git(["add", ".changeset/sharing-patch.md"]);
			git(["commit", "-m", "real changeset"]);
			const withPatch = await checkChangesets({ repoRoot: dir, baseSha });
			expect(withPatch.ok).toBe(true);
			expect(withPatch.reason).toBe("changeset-present");
			expect(withPatch.plannedReleases).toEqual(["@rolebook/sharing"]);

			// 5. Release consumption (deleting changesets while bumping versions) passes.
			const releaseBase = git(["rev-parse", "HEAD"]);
			rmSync(join(dir, ".changeset/internal-refactor.md"));
			rmSync(join(dir, ".changeset/sharing-patch.md"));
			writeFile(
				dir,
				"packages/sharing/package.json",
				JSON.stringify({ name: "@rolebook/sharing", version: "1.0.1" }, null, 2),
			);
			git(["add", "-A"]);
			git(["commit", "-m", "release 1.0.1"]);
			const consumed = await checkChangesets({ repoRoot: dir, baseSha: releaseBase });
			expect(consumed.ok).toBe(true);
			expect(consumed.reason).toBe("release-consumption");
			expect(consumed.affectedPackages).toEqual(["@rolebook/sharing"]);
			expect(consumed.changesetFiles.sort()).toEqual([
				".changeset/internal-refactor.md",
				".changeset/sharing-patch.md",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("checkChangesets validates planned releases against skills manifest, CLI recipes, and query-postgres Core peer", async () => {
		const { dir, baseSha } = initFixtureRepo();
		try {
			const git = (args: string[]) =>
				execFileSync("git", args, {
					cwd: dir,
					encoding: "utf8",
					env: {
						...process.env,
						GIT_AUTHOR_NAME: "Test",
						GIT_AUTHOR_EMAIL: "test@example.com",
						GIT_COMMITTER_NAME: "Test",
						GIT_COMMITTER_EMAIL: "test@example.com",
					},
				}).trim();

			writeFile(
				dir,
				"packages/better-auth/package.json",
				JSON.stringify(
					{
						name: "@rolebook/better-auth",
						version: "1.4.0",
						peerDependencies: { "@rolebook/sharing": "^1.0.0" },
					},
					null,
					2,
				),
			);
			writeFile(
				dir,
				"skills/manifest.json",
				JSON.stringify(
					{
						requirements: {
							"better-auth": {
								package: "@rolebook/better-auth",
								range: ">=1.2.0 <2.0.0",
								sqliteRange: ">=1.3.0 <2.0.0",
							},
						},
					},
					null,
					2,
				),
			);
			writeFile(
				dir,
				"packages/cli/src/recipes.ts",
				`export const PACKAGE_RANGES = { "@rolebook/better-auth": "^1.2.0" };\n` +
					`export const SQLITE_PACKAGE_RANGES = { "@rolebook/better-auth": "^1.3.0" };\n` +
					`export function recipePackages() { return { dependencies: ["@rolebook/better-auth"], devDependencies: [] }; }\n`,
			);
			writeFile(
				dir,
				".github/ci/release-inventory.json",
				JSON.stringify({ packages: [{ name: "@rolebook/better-auth", latestPublished: "1.4.0" }] }),
			);
			git(["add", "-A"]);
			git(["commit", "-m", "setup compatibility fixtures"]);
			const fixtureBase = git(["rev-parse", "HEAD"]);

			writeFile(
				dir,
				".changeset/bump-ba.md",
				'---\n"@rolebook/better-auth": major\n---\n\nBreaking Better Auth change.\n',
			);
			git(["add", ".changeset/bump-ba.md"]);
			git(["commit", "-m", "changeset-only major bump"]);
			expect(gitChangedPaths(dir, fixtureBase)).toEqual([".changeset/bump-ba.md"]);
			await expect(checkChangesets({ repoRoot: dir, baseSha: fixtureBase })).rejects.toThrow(
				/skills\/manifest\.json: @rolebook\/better-auth version 2\.0\.0 does not satisfy >=1\.2\.0 <2\.0\.0[\s\S]*skills\/manifest\.json: @rolebook\/better-auth version 2\.0\.0 does not satisfy sqliteRange >=1\.3\.0 <2\.0\.0[\s\S]*packages\/cli recipes: @rolebook\/better-auth \^1\.2\.0 does not cover the planned 2\.0\.0/,
			);

			// Deleting a required changeset on a changeset-only diff must still fail skills/manifest.json.
			rmSync(join(dir, ".changeset/bump-ba.md"));
			writeFile(
				dir,
				"skills/manifest.json",
				JSON.stringify(
					{
						requirements: {
							"better-auth": {
								package: "@rolebook/better-auth",
								range: ">=1.5.0 <2.0.0",
								sqliteRange: ">=1.5.0 <2.0.0",
							},
						},
					},
					null,
					2,
				),
			);
			writeFile(
				dir,
				".changeset/minor-ba.md",
				'---\n"@rolebook/better-auth": minor\n---\n\nAdd features required by skills.\n',
			);
			git(["add", "-A"]);
			git(["commit", "-m", "bump skills floor with minor changeset"]);
			const skillsBase = git(["rev-parse", "HEAD"]);
			const withMinor = await checkChangesets({ repoRoot: dir, baseSha: skillsBase });
			expect(withMinor).toEqual({
				ok: true,
				reason: "no-published-package-changes",
				affectedPackages: [],
				changesetFiles: [],
				plannedReleases: ["@rolebook/better-auth"],
			});

			rmSync(join(dir, ".changeset/minor-ba.md"));
			git(["add", "-A"]);
			git(["commit", "-m", "delete required minor changeset"]);
			expect(gitChangedPaths(dir, skillsBase)).toEqual([".changeset/minor-ba.md"]);
			await expect(checkChangesets({ repoRoot: dir, baseSha: skillsBase })).rejects.toThrow(
				/skills\/manifest\.json: @rolebook\/better-auth version 1\.4\.0 does not satisfy >=1\.5\.0 <2\.0\.0[\s\S]*skills\/manifest\.json: @rolebook\/better-auth version 1\.4\.0 does not satisfy sqliteRange >=1\.5\.0 <2\.0\.0/,
			);

			writeFile(
				dir,
				"skills/manifest.json",
				JSON.stringify(
					{
						requirements: {
							"better-auth": {
								package: "@rolebook/better-auth",
								range: ">=1.2.0 <2.0.0",
								sqliteRange: ">=1.3.0 <2.0.0",
							},
						},
					},
					null,
					2,
				),
			);
			writeFile(
				dir,
				"packages/query-postgres/package.json",
				JSON.stringify(
					{
						name: "@rolebook/query-postgres",
						version: "0.2.0",
						peerDependencies: { "@rolebook/core": "^1.1.0" },
					},
					null,
					2,
				),
			);
			git(["add", "-A"]);
			git(["commit", "-m", "query-postgres requires core 1.1.0"]);
			await expect(checkChangesets({ repoRoot: dir, baseSha })).rejects.toThrow(
				/@rolebook\/query-postgres peer @rolebook\/core \^1\.1\.0 excludes 1\.0\.0|Missing planned Core peer for @rolebook\/query-postgres/,
			);

			writeFile(
				dir,
				".changeset/bump-core.md",
				'---\n"@rolebook/core": minor\n---\n\nAdd subpath for query-postgres.\n',
			);
			git(["add", ".changeset/bump-core.md"]);
			git(["commit", "-m", "plan core minor"]);
			const ok = await checkChangesets({ repoRoot: dir, baseSha });
			expect(ok.ok).toBe(true);
			expect(ok.plannedReleases).toContain("@rolebook/core");

			// Direct compatibility check catches missing query-postgres Core peer, missing repo packages
			// in skills/manifest.json and CLI recipes, and incompatible recipe peers before release planning runs.
			expect(() => validatePlannedReleaseCompatibility(dir, [])).toThrow(
				/Missing planned Core peer for @rolebook\/query-postgres/,
			);
			writeFile(
				dir,
				"skills/manifest.json",
				JSON.stringify(
					{
						requirements: {
							missing: {
								package: "@rolebook/missing-skill-pkg",
								range: ">=1.0.0 <2.0.0",
							},
						},
					},
					null,
					2,
				),
			);
			writeFile(
				dir,
				"packages/cli/src/recipes.ts",
				`export const PACKAGE_RANGES = { "@rolebook/better-auth": "^1.2.0", "@rolebook/sharing": "^1.0.0" };\n` +
					`export const SQLITE_PACKAGE_RANGES = PACKAGE_RANGES;\n` +
					`export function recipePackages() { return { dependencies: ["@rolebook/better-auth", "@rolebook/sharing", "@rolebook/missing"], devDependencies: [] }; }\n`,
			);
			writeFile(
				dir,
				"packages/better-auth/package.json",
				JSON.stringify(
					{
						name: "@rolebook/better-auth",
						version: "1.4.0",
						peerDependencies: { "@rolebook/sharing": "^2.0.0" },
					},
					null,
					2,
				),
			);
			expect(() => validatePlannedReleaseCompatibility(dir, [])).toThrow(
				/skills\/manifest\.json: @rolebook\/missing-skill-pkg is not in this repository[\s\S]*packages\/cli recipes: @rolebook\/better-auth@1\.4\.0 needs @rolebook\/sharing \^2\.0\.0, but the recipe allows 1\.0\.0[\s\S]*packages\/cli recipes: @rolebook\/missing is not in this repository/,
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("checkChangesets accepts the actual checkout's planned releases", async () => {
		// With every file list given, the base is never read. The experiment jobs run this suite in a
		// copy of the checkout that is not a Git repository.
		const result = await checkChangesets({
			repoRoot,
			baseSha: "0".repeat(40),
			changedFiles: [],
			addedOrModifiedChangesets: [],
			deletedChangesets: [],
		});
		expect(result.ok).toBe(true);
	});
});
