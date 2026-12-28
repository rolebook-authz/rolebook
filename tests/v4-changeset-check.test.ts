import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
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

const gitIn = (cwd: string) => (args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	}).trim();

const recorded = (name: string, latestPublished: string | null) => ({
	".github/ci/release-inventory.json": JSON.stringify({ packages: [{ name, latestPublished }] }),
});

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

	const git = gitIn(dir);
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
		expect(isChangesetMarkdown(".changeset/readme.md")).toBe(false);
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
			const git = gitIn(dir);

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
			for (const [path, text] of Object.entries(recorded("@rolebook/sharing", "1.0.1")))
				writeFile(dir, path, text);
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

	describe("pending changesets and package coverage", () => {
		const changeset = (releases: Record<string, string>, summary = "Describe the change.") =>
			`---\n${Object.entries(releases)
				.map(([name, type]) => `"${name}": ${type}\n`)
				.join("")}---\n\n${summary}\n`;
		const sharingVersion = (version: string) =>
			JSON.stringify({ name: "@rolebook/sharing", version }, null, 2);
		const core = { "src/index.ts": "export const ok = 2;\n" };
		const sharing = { "packages/sharing/src/index.ts": "export const sharing = 2;\n" };
		const inventory = (latestPublished: string | null) =>
			recorded("@rolebook/sharing", latestPublished);
		const bump = { "packages/sharing/package.json": sharingVersion("1.0.1") };
		const release = { ...bump, ...inventory("1.0.1") };
		const pending = { ".changeset/pending.md": changeset({ "@rolebook/sharing": "patch" }) };
		const empty = { ".changeset/pending.md": changeset({}) };
		const dropped = { ".changeset/pending.md": null };
		const initial = {
			...inventory(null),
			".changeset/pending.md": changeset({ "@rolebook/sharing": "none" }, "initial: Publish 1.0.0"),
		};
		const none = { ".changeset/pending.md": changeset({ "@rolebook/sharing": "none" }) };
		const mixed = {
			".changeset/pending.md": changeset({
				"@rolebook/sharing": "patch",
				"@rolebook/core": "none",
			}),
		};
		type Files = Record<string, string | null>;

		/** Checks `change` on top of a base commit holding `before`. A null file is deleted. */
		async function check(before: Files, change: Files, afterBase?: Files) {
			const { dir } = initFixtureRepo();
			try {
				const git = gitIn(dir);
				const commit = (files: Files) => {
					for (const [path, text] of Object.entries(files)) {
						if (text === null) rmSync(join(dir, path));
						else writeFile(dir, path, text);
					}
					git(["add", "-A"]);
					git(["commit", "--allow-empty", "-m", "change"]);
					return git(["rev-parse", "HEAD"]);
				};
				const start = commit(before);
				let baseSha = start;
				if (afterBase) {
					baseSha = commit(afterBase);
					git(["checkout", "-q", "-b", "feature", start]);
				}
				commit(change);
				return await checkChangesets({ repoRoot: dir, baseSha });
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}

		const notReleased = /pending\.md: @rolebook\/sharing has no patch release/;
		test.each([
			["with an unrelated package change", pending, { ...core, ...dropped }, notReleased],
			["with a change to its own package", pending, { ...sharing, ...dropped }, notReleased],
			["on its own", pending, dropped, notReleased],
			[
				"with an added changeset for the change",
				pending,
				{ ...core, ...dropped, ".changeset/new.md": changeset({ "@rolebook/core": "patch" }) },
				notReleased,
			],
			[
				"with a smaller bump than it asks for",
				{ ".changeset/pending.md": changeset({ "@rolebook/sharing": "minor" }) },
				{ ...release, ...dropped },
				/pending\.md: @rolebook\/sharing has no minor release/,
			],
			[
				"with a release of only one of its packages",
				{
					".changeset/pending.md": changeset({
						"@rolebook/core": "patch",
						"@rolebook/sharing": "patch",
					}),
				},
				{ ...release, ...dropped },
				/pending\.md: @rolebook\/core has no patch release/,
			],
			["when empty and nothing is released", empty, dropped, /pending\.md: nothing is released/],
			[
				"when empty beside a version bump the inventory does not record",
				{ ...empty, ...inventory("1.0.0") },
				{ ...bump, ...dropped },
				/pending\.md: nothing is released/,
			],
			[
				"with a version bump the inventory does not record",
				{ ...pending, ...inventory("1.0.0") },
				{ ...bump, ...dropped },
				notReleased,
			],
			[
				"with a version bump the inventory had already recorded",
				{ ...pending, ...inventory("1.0.1") },
				{ ...bump, ...dropped },
				notReleased,
			],
			["when it only says none", none, dropped, /pending\.md: nothing is released/],
			["with none for one package and no release of the other", mixed, dropped, notReleased],
			[
				"for an initial publication that is not recorded",
				initial,
				dropped,
				/pending\.md: @rolebook\/sharing has no release/,
			],
			[
				"when empty beside a newly recorded version with no version bump",
				{ ...empty, ...inventory("0.9.0") },
				{ ...inventory("1.0.0"), ...dropped },
				/pending\.md: nothing is released/,
			],
			[
				"for an initial publication of a published package recorded again with no version bump",
				{ ...initial, ...inventory("0.9.0") },
				{ ...inventory("1.0.0"), ...dropped },
				/pending\.md: @rolebook\/sharing has no release/,
			],
		] as Array<[string, Files, Files, RegExp]>)(
			"refuses to drop a pending changeset %s",
			async (_name, before, change, error) => {
				await expect(check(before, change)).rejects.toThrow(error);
			},
		);

		test.each([
			["a release that bumps the package", pending, { ...release, ...dropped }],
			[
				"a release of a package the inventory already lists",
				{ ...pending, ...inventory("1.0.0") },
				{ ...release, ...dropped },
			],
			[
				"an empty changeset in a release",
				{ ...empty, ".changeset/real.md": pending[".changeset/pending.md"] },
				{ ...release, ...dropped, ".changeset/real.md": null },
			],
			[
				"a none changeset in a release",
				{ ...none, ".changeset/real.md": pending[".changeset/pending.md"] },
				{ ...release, ...dropped, ".changeset/real.md": null },
			],
			["a release of the only package a mixed changeset bumps", mixed, { ...release, ...dropped }],
			["a recorded initial publication", initial, { ...inventory("1.0.0"), ...dropped }],
		] as Array<[string, Files, Files]>)("accepts %s", async (_name, before, change) => {
			expect((await check(before, change)).ok).toBe(true);
		});

		test("a Core release may restamp its version in the unpublished testkit fixture", async () => {
			const testkit = {
				"packages/sharing-testkit/package.json": JSON.stringify({
					name: "@rolebook/sharing-testkit",
					version: "1.0.0",
				}),
			};
			const pin = {
				"packages/sharing-testkit/fixtures/decision-contract-v1/manifest.json": "{}\n",
			};
			const coreRelease = {
				"package.json": JSON.stringify({
					name: "@rolebook/core",
					version: "1.0.1",
					workspaces: ["packages/*", "skills"],
				}),
				...recorded("@rolebook/core", "1.0.1"),
			};
			const before = {
				...testkit,
				".changeset/pending.md": changeset({ "@rolebook/core": "patch" }),
			};
			expect(await check(before, { ...coreRelease, ...pin, ...dropped })).toMatchObject({
				reason: "release-consumption",
				affectedPackages: ["@rolebook/core"],
			});
			await expect(
				check({ ...testkit, ...pending }, { ...release, ...pin, ...dropped }),
			).rejects.toThrow(/require a changeset for: @rolebook\/sharing-testkit\n/);
		});

		test("refuses a version bump that consumes no changeset", async () => {
			await expect(check({}, release)).rejects.toThrow(
				/require a changeset for: @rolebook\/sharing\n/,
			);
		});

		test("a file the changeset reader skips does not count as a changeset", async () => {
			const hidden = { ".changeset/.hidden.md": changeset({ "@rolebook/sharing": "patch" }) };
			const skipped = /\.changeset\/\.hidden\.md is not read as a changeset/;
			for (const change of [
				hidden,
				{ ...sharing, ...hidden },
				{ ...core, ".changeset/.hidden.md": changeset({}) },
			])
				await expect(check({}, change)).rejects.toThrow(skipped);
			await expect(
				check({ ...pending, ...hidden }, { ...release, ...dropped, ".changeset/.hidden.md": null }),
			).rejects.toThrow(skipped);
		});

		test("a readme in any letter case does not count as a changeset", async () => {
			// Given as a list: on a case-insensitive disk this path is the fixture's README.md.
			const { dir, baseSha } = initFixtureRepo();
			try {
				await expect(
					checkChangesets({
						repoRoot: dir,
						baseSha,
						changedFiles: ["packages/sharing/src/index.ts", ".changeset/readme.md"],
						addedOrModifiedChangesets: [".changeset/readme.md"],
						deletedChangesets: [],
					}),
				).rejects.toThrow(/require a changeset for: @rolebook\/sharing\n/);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("refuses a changeset that names another package only", async () => {
			await expect(check({}, { ...core, ...pending })).rejects.toThrow(
				/require a changeset for: @rolebook\/core\n/,
			);
			await expect(check({}, { ...core, ...sharing, ...pending })).rejects.toThrow(
				/require a changeset for: @rolebook\/core\n/,
			);
			const both = { ".changeset/new.md": changeset({ "@rolebook/core": "patch" }) };
			expect(await check({}, { ...core, ...sharing, ...pending, ...both })).toMatchObject({
				reason: "changeset-present",
				affectedPackages: ["@rolebook/core", "@rolebook/sharing"],
			});
		});

		test("replaces a pending changeset that is edited in place", async () => {
			expect(await check(pending, { ...sharing, ...empty })).toMatchObject({
				reason: "changeset-present",
				plannedReleases: [],
			});
		});

		test("an emptied or edited empty changeset does not waive other packages", async () => {
			const uncovered = (name: string) => new RegExp(`require a changeset for: ${name}\\n`);
			// Emptying a pending changeset covers only what it named.
			await expect(check(pending, { ...core, ...empty })).rejects.toThrow(
				uncovered("@rolebook/core"),
			);
			await expect(check(pending, { ...core, ...sharing, ...empty })).rejects.toThrow(
				uncovered("@rolebook/core"),
			);
			// One that was already empty named nothing.
			const reworded = { ".changeset/pending.md": changeset({}, "Another reason.") };
			await expect(check(empty, { ...sharing, ...reworded })).rejects.toThrow(
				uncovered("@rolebook/sharing"),
			);
			// A new one still covers the whole change, also beside an emptied one.
			const added = { ".changeset/new.md": changeset({}) };
			for (const change of [added, { ...added, ...empty }])
				expect(await check(pending, { ...core, ...sharing, ...change })).toMatchObject({
					reason: "changeset-present",
					affectedPackages: ["@rolebook/core", "@rolebook/sharing"],
				});
		});

		test("checks a staged release record from file lists, before it is committed", async () => {
			const { dir } = initFixtureRepo();
			try {
				const git = gitIn(dir);
				writeFile(dir, ".changeset/pending.md", mixed[".changeset/pending.md"]);
				git(["add", "-A"]);
				git(["commit", "-m", "pending"]);
				const baseSha = git(["rev-parse", "HEAD"]);
				rmSync(join(dir, ".changeset/pending.md"));
				const record = (version: string) => {
					writeFile(dir, "packages/sharing/package.json", sharingVersion(version));
					for (const [path, text] of Object.entries(inventory(version))) writeFile(dir, path, text);
					git(["add", "-A"]);
					return checkChangesets({
						repoRoot: dir,
						baseSha,
						changedFiles: [".changeset/pending.md", "packages/sharing/package.json"],
						addedOrModifiedChangesets: [],
						deletedChangesets: [".changeset/pending.md"],
					});
				};
				expect(await record("1.0.1")).toMatchObject({ reason: "release-consumption" });
				await expect(record("1.0.0")).rejects.toThrow(notReleased);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		test("compares with the commit the branch started from, not a release that landed later", async () => {
			await expect(
				check(pending, { ...core, ...dropped }, { ...release, ...dropped }),
			).rejects.toThrow(notReleased);
			expect(
				(await check(pending, { "docs/guide.md": "# Guide\n" }, { ...release, ...dropped })).ok,
			).toBe(true);
		});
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

			const coreBase = git(["rev-parse", "HEAD"]);
			writeFile(
				dir,
				".changeset/bump-core.md",
				'---\n"@rolebook/core": minor\n---\n\nAdd subpath for query-postgres.\n',
			);
			git(["add", ".changeset/bump-core.md"]);
			git(["commit", "-m", "plan core minor"]);
			// It does not cover the other packages that changed since the first commit.
			await expect(checkChangesets({ repoRoot: dir, baseSha })).rejects.toThrow(
				/require a changeset for: @rolebook\/better-auth, @rolebook\/query-postgres\n/,
			);
			const ok = await checkChangesets({ repoRoot: dir, baseSha: coreBase });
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

describe("changeset check on merge groups", () => {
	const SOURCE = "packages/sharing/src/index.ts";
	const MANIFEST = "packages/sharing/package.json";
	const RATIONALE =
		"Docs unchanged: no public behavior changes.\nSkills unchanged: no public behavior changes.\n";
	const changeset = (type: string, summary: string) =>
		`---\n"@rolebook/sharing": ${type}\n---\n\n${summary}\n`;

	/** The fixture repository with the real command in it, and the merges a queue would make. */
	function initQueue() {
		const { dir } = initFixtureRepo();
		const git = gitIn(dir);
		// Copied, because the command reads the repository it is stored in.
		for (const source of [".github/scripts", "scripts/release"])
			cpSync(join(repoRoot, source), join(dir, source), { recursive: true });
		symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"));
		writeFile(dir, ".gitignore", "node_modules\n");
		writeFile(dir, SOURCE, "export const first = 1;\n\n\n\n\nexport const last = 1;\n");
		const commit = () => {
			git(["add", "-A"]);
			git(["commit", "-m", "change"]);
			return git(["rev-parse", "HEAD"]);
		};
		const main = commit();
		return {
			dir,
			main,
			/** The head of a pull request that branched from `from`. A null content deletes the file. */
			branch(from: string, files: Record<string, string | null>) {
				git(["checkout", "--quiet", "--detach", from]);
				for (const [path, content] of Object.entries(files))
					if (content === null) rmSync(join(dir, path));
					else writeFile(dir, path, content);
				return commit();
			},
			/** Runs the command on the commit the queue makes for `head` behind `behind`. */
			check(behind: string, head: string, base = behind, summary = "") {
				git(["checkout", "--quiet", "--detach", behind]);
				git(["merge", "--quiet", "--no-ff", "-m", "group", head]);
				const { exitCode, stdout, stderr } = Bun.spawnSync(
					[process.execPath, ".github/scripts/changeset-check-cli.ts", "--base", base],
					{ cwd: dir, env: { ...process.env, GITHUB_STEP_SUMMARY: summary } },
				);
				return {
					group: git(["rev-parse", "HEAD"]),
					exitCode,
					reason: exitCode === 0 ? JSON.parse(stdout.toString()).reason : undefined,
					stderr: stderr.toString(),
				};
			},
		};
	}
	const first = "export const first = 2;\n\n\n\n\nexport const last = 1;\n";
	const last = "export const first = 1;\n\n\n\n\nexport const last = 2;\n";

	test("a changeset or rationale of the entry ahead does not count for the next one", () => {
		const { dir, main, branch, check } = initQueue();
		try {
			const ahead = branch(main, {
				[SOURCE]: first,
				".changeset/ahead.md": changeset("patch", `Fix sharing.\n\n${RATIONALE}`),
			});
			const { group, ...passed } = check(main, ahead);
			expect(passed).toMatchObject({ exitCode: 0, reason: "changeset-present" });

			const none = branch(main, { [SOURCE]: last });
			const withoutChangeset = check(group, none);
			expect(withoutChangeset.exitCode).toBe(1);
			expect(withoutChangeset.stderr).toContain("published package changes require a changeset");
			// Compared with main, the changeset ahead would have hidden the missing one.
			expect(check(group, none, main)).toMatchObject({ exitCode: 0, reason: "changeset-present" });

			const bare = branch(main, {
				[SOURCE]: last,
				".changeset/next.md": changeset("patch", "Fix sharing again."),
			});
			const withoutRationale = check(group, bare);
			expect(withoutRationale.exitCode).toBe(1);
			expect(withoutRationale.stderr).toContain("Update Docs or explain in the changeset");
			expect(check(group, bare, main)).toMatchObject({ exitCode: 0, reason: "changeset-present" });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("the command adds the cumulative plan to the step summary without affecting its result", () => {
		const { dir, main, branch, check } = initQueue();
		const file = join(dir, ".git/summary.md");
		try {
			writeFileSync(file, "Earlier text\n");
			const ahead = branch(main, {
				".changeset/ahead.md": changeset("minor", `Add sharing.\n\n${RATIONALE}`),
			});
			const { group } = check(main, ahead);
			const next = branch(main, {
				[SOURCE]: first,
				".changeset/next.md": changeset("patch", `Fix sharing.\n\n${RATIONALE}`),
			});
			expect(check(group, next, group, file)).toMatchObject({ exitCode: 0, stderr: "" });
			const written = readFileSync(file, "utf8");
			expect(written).toStartWith("Earlier text\n## Pending package releases\n");
			expect(written).toContain(
				"| `@rolebook/sharing` | `1.0.0` | `1.1.0` | minor | explicit, 2 changesets | none |",
			);

			// A refused change still shows its plan, and still fails.
			writeFileSync(file, "");
			const none = branch(main, { [SOURCE]: last });
			const refused = check(group, none, group, file);
			expect(refused.exitCode).toBe(1);
			expect(refused.stderr).toContain("published package changes require a changeset");
			expect(readFileSync(file, "utf8")).toContain("| `1.1.0` | minor |");

			// The folder cannot be written as a file.
			const unwritable = check(group, next, group, dir);
			expect(unwritable).toMatchObject({ exitCode: 0, reason: "changeset-present" });
			expect(unwritable.stderr).toContain("The release plan summary was not written:");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("two entries that pass alone fail together when their changesets conflict", () => {
		const { dir, main, branch, check } = initQueue();
		try {
			const initial = branch(main, {
				".changeset/initial.md": changeset("none", "initial: First publication."),
			});
			const bump = branch(main, { ".changeset/bump.md": changeset("patch", "Fix sharing.") });
			const { group, exitCode } = check(main, initial);
			expect(exitCode).toBe(0);
			expect(check(main, bump).exitCode).toBe(0);
			const combined = check(group, bump);
			expect(combined.exitCode).toBe(1);
			expect(combined.stderr).toContain(
				"initial publication of @rolebook/sharing is combined with a version bump",
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);

	test("a release record that consumes changesets passes", () => {
		const { dir, main, branch, check } = initQueue();
		try {
			const candidate = branch(main, {
				".changeset/fix.md": changeset("patch", `Fix sharing.\n\n${RATIONALE}`),
			});
			const record = branch(candidate, {
				".changeset/fix.md": null,
				[MANIFEST]: JSON.stringify({ name: "@rolebook/sharing", version: "1.0.1" }, null, 2),
				"packages/sharing/CHANGELOG.md": "# @rolebook/sharing\n\n## 1.0.1\n",
				...recorded("@rolebook/sharing", "1.0.1"),
			});
			expect(check(candidate, record)).toMatchObject({
				exitCode: 0,
				reason: "release-consumption",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 30_000);
});
