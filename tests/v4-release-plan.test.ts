import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { requiredPublicationFiles } from "../.github/scripts/publication-files";
import { queryCoreVersion, stageCorePeer } from "../.github/scripts/query-consumer";
import { readmePinProblems } from "../.github/scripts/readme-packages";
import {
	assertMappedManifest,
	assertPublishedRanges,
	assertRolebookIsVisible,
	authorChangeset,
	discoverReleasePackages,
	gitDiff,
	loadReleasePlan,
	manifestForPlan,
	originalDirectory,
	prepareRelease,
	releaseBuildOrder,
	releasePackOrder,
	preserveWorkspaceRanges,
	rangeCovers,
	renderChangeset,
	reviewReleasePlan,
	splitInitialChangesets,
	stageReleaseWorkspace,
	stagingLayout,
	updateLockMetadata,
	type PlannedRelease,
} from "../.github/scripts/release-plan";

const repo = join(import.meta.dir, "..");
const config = readFileSync(join(repo, ".changeset/config.json"), "utf8");

function manifest(name: string, version: string, extra: Record<string, unknown> = {}) {
	return {
		name,
		version,
		type: "module",
		license: "Apache-2.0",
		files: ["dist", "NOTICE"],
		scripts: { build: "mkdir -p dist && printf 'export {}\\n' > dist/index.js" },
		...extra,
	};
}

const fixtureScripts = [
	".github/scripts/workspaces.ts",
	".github/scripts/selection.ts",
	".github/scripts/check-manifest-lock.ts",
	".github/ci/workspace-graph.mjs",
	".github/ci/affected.json",
] as const;

function writeFixture(mutate: (root: string) => void): string {
	const root = mkdtempSync(join(tmpdir(), "rolebook-release-"));
	mkdirSync(join(root, ".changeset"), { recursive: true });
	mkdirSync(join(root, ".github/scripts"), { recursive: true });
	mkdirSync(join(root, ".github/ci"), { recursive: true });
	// Share one formatter across fixtures. Bun measures each staged copy separately, and
	// a release with no dependency updates exercises only the empty case.
	writeFileSync(
		join(root, ".changeset/config.json"),
		JSON.stringify({
			...JSON.parse(config),
			changelog: pathToFileURL(join(repo, ".changeset/changelog.ts")).href,
		}),
	);
	writeFileSync(join(root, ".changeset/README.md"), "# Changesets\n");
	for (const relativePath of fixtureScripts) {
		writeFileSync(join(root, relativePath), readFileSync(join(repo, relativePath), "utf8"));
	}
	mutate(root);
	for (const args of [
		["init", "-q"],
		["add", "."],
		[
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"commit",
			"-qm",
			"Release fixture",
		],
	]) {
		execFileSync("git", args, { cwd: root });
	}
	return root;
}

/** Writes a package manifest with the licence files and README every tarball must hold. */
function put(root: string, directory: string, body: Record<string, unknown>): void {
	const path = join(root, directory);
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "package.json"), `${JSON.stringify(body, null, "\t")}\n`);
	for (const file of ["LICENSE", "NOTICE", "README.md"])
		writeFileSync(join(path, file), `${file}\n`);
}

function lockFor(
	rootManifest: Record<string, unknown>,
	packages: Array<[string, Record<string, unknown>]>,
): string {
	const workspaces: Record<string, unknown> = {
		"": {
			name: rootManifest.name,
			...(rootManifest.dependencies ? { dependencies: rootManifest.dependencies } : {}),
			...(rootManifest.peerDependencies ? { peerDependencies: rootManifest.peerDependencies } : {}),
		},
	};
	for (const [directory, body] of packages) {
		workspaces[directory] = {
			name: body.name,
			version: body.version,
			...(body.dependencies ? { dependencies: body.dependencies } : {}),
			...(body.peerDependencies ? { peerDependencies: body.peerDependencies } : {}),
		};
	}
	return `${JSON.stringify({ lockfileVersion: 1, workspaces }, null, 2)}\n`;
}

function release(
	partial: Partial<PlannedRelease> &
		Pick<PlannedRelease, "name" | "oldVersion" | "newVersion" | "type">,
): PlannedRelease {
	return {
		directory: "packages/example",
		explicit: false,
		initial: false,
		changesetIds: [],
		peerUpdates: {},
		...partial,
	};
}

describe("Changesets release plan", () => {
	test("the pinned config does not set the removed peer option", () => {
		expect(config).not.toContain("onlyUpdatePeerDependentsWhenOutOfRange");
		const parsed = JSON.parse(config) as {
			fixed: unknown[];
			linked: unknown[];
			commit: boolean;
			access: string;
			baseBranch: string;
			privatePackages: { version: boolean; tag: boolean };
			updateInternalDependencies: string;
		};
		expect(parsed.fixed).toEqual([]);
		expect(parsed.linked).toEqual([]);
		expect(parsed.commit).toBe(false);
		expect(parsed.access).toBe("public");
		expect(parsed.baseBranch).toBe("main");
		expect(parsed.updateInternalDependencies).toBe("patch");
		expect(parsed.privatePackages).toEqual({ version: false, tag: false });
	});

	test("literal workspaces contribute their own manifest and never their build output", async () => {
		const root = writeFixture((dir) => {
			put(
				dir,
				".",
				manifest("@rolebook/core", "1.0.0", {
					workspaces: ["packages/*", "examples/app", "skills"],
				}),
			);
			put(dir, "packages/adapter", manifest("@rolebook/adapter", "1.0.0"));
			put(dir, "examples/app", manifest("app", "0.0.0", { private: true }));
			put(dir, "skills", manifest("skills", "0.0.0", { private: true }));
			put(dir, "examples/app/.next", { type: "commonjs" });
			put(dir, "skills/dist", manifest("generated", "1.0.0"));
		});
		try {
			const { packages, seesRoot } = await discoverReleasePackages(root);
			expect(packages.map((pkg) => pkg.directory).sort()).toEqual([
				".",
				"examples/app",
				"packages/adapter",
				"skills",
			]);
			expect(
				stagingLayout(packages, seesRoot)
					.map((entry) => entry.name)
					.sort(),
			).toEqual(["@rolebook/adapter", "@rolebook/core"]);
			put(root, "examples/app", { private: true });
			await expect(discoverReleasePackages(root)).rejects.toThrow(/needs a name and version/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("Changesets omits the root package until staging maps it back", async () => {
		const discovered = await discoverReleasePackages(repo);
		expect(discovered.seesRoot).toBe(false);
		expect(
			discovered.packages.some((pkg) => pkg.name === "@rolebook/core" && pkg.directory === "."),
		).toBe(true);
		const layout = stagingLayout(discovered.packages, false);
		expect(layout.find((entry) => entry.name === "@rolebook/core")).toEqual({
			name: "@rolebook/core",
			from: ".",
			staged: "packages/core",
		});
		expect(() => originalDirectory(layout, "packages/missing")).toThrow(/not mapped/);
		expect(() =>
			stagingLayout(
				[
					{
						name: "a",
						version: "0.1.0",
						directory: "packages/same",
						private: false,
						manifest: { name: "a", version: "0.1.0" },
					},
					{
						name: "b",
						version: "0.1.0",
						directory: "other/same",
						private: false,
						manifest: { name: "b", version: "0.1.0" },
					},
				],
				false,
			),
		).toThrow(/no unique staged directory/);
		const loaded = await loadReleasePlan(repo);
		rmSync(loaded.staging, { recursive: true, force: true });
		expect(loaded.document.seesRoot).toBe(false);
		expect(loaded.document.staged).toBe(true);
		const quiet = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
		});
		try {
			const empty = await loadReleasePlan(quiet);
			rmSync(empty.staging, { recursive: true, force: true });
			expect(empty.document.releases).toEqual([]);
		} finally {
			rmSync(quiet, { recursive: true, force: true });
		}
		const inventory = JSON.parse(
			readFileSync(join(repo, ".github/ci/release-inventory.json"), "utf8"),
		) as {
			packages: Array<{
				name: string;
				directory: string;
				intendedVersion: string;
				latestPublished: string | null;
			}>;
		};
		const publishable = discovered.packages.filter((pkg) => !pkg.private);
		expect(inventory.packages.map((pkg) => pkg.name).sort()).toEqual(
			publishable.map((pkg) => pkg.name).sort(),
		);
		for (const pkg of inventory.packages) {
			const found = publishable.find((item) => item.name === pkg.name);
			expect(found?.directory).toBe(pkg.directory);
			expect(found?.version).toBe(pkg.intendedVersion);
			// An unpublished package records null; a published one records its intended version.
			if (pkg.latestPublished !== null) expect(pkg.latestPublished).toBe(pkg.intendedVersion);
		}
	});

	// Versions the checker compares pins with: Core stays on 4.0.0, the CLI is released as 1.2.1.
	const releasedVersions = new Map([
		["@rolebook/core", "4.0.0"],
		["@rolebook/cli", "1.2.1"],
	]);
	test.each([
		["“`@rolebook/cli` 1.2.1-rc.1”", "@rolebook/cli pins 1.2.1-rc.1, expected 1.2.1"],
		["`@rolebook/cli`\n1.2.0", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["`@rolebook/cli` 1.2.1-rc.1", "@rolebook/cli pins 1.2.1-rc.1, expected 1.2.1"],
		["`@rolebook/cli` 1.2.1", null],
		['npx "@rolebook/cli@ ==1.2.0" init', "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["~~~sh\nnpx @rolebook/cli@1.2.0_compat --help\n~~~", null],
		["~~~sh\nnpx @rolebook/cli@1.2.0\\\n  --help\n~~~", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["Can I install @rolebook/cli@1.2.0?", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["~~~sh\nnpx @rolebook/cli@1.2.1\\\n  --help\n~~~\n\nCan I install @rolebook/cli@1.2.1?", null],
		["npx @rolebook/cli@1.2.0&& true", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["Use @rolebook/cli@1.2.0! to install the compatibility tag.", null],
		["`@rolebook/core/openapi.json` 0.0.1", "@rolebook/core pins 0.0.1, expected 4.0.0"],
		["`@rolebook/cli` 1.2.0", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["`npx @rolebook/cli@1.2.0 init`", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["`npx @rolebook/cli@1.2.0_compat --help`", null],
		["**@rolebook/cli@1.2.0**", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["[@rolebook/cli@1.2.0](#development)", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["@rolebook/core@0.0.1", "@rolebook/core pins 0.0.1, expected 4.0.0"],
	])("README package pin: %s", (text, problem) => {
		expect(readmePinProblems(text, releasedVersions)).toEqual(problem === null ? [] : [problem]);
	});

	for (const [example, expected] of [
		// The SQLite companion table lists compatibility floors, even after a CLI patch.
		[null, null],
		["Use `@rolebook/cli` 1.2.0; run init.", "@rolebook/cli pins 1.2.0, expected 1.2.1"],
		["Use `@rolebook/cli` 1.2.1; run init.", null],
	] as const) {
		test(`check README package argument before packaging: ${example ?? "repository README"}`, async () => {
			const core = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
			const cli = manifest("@rolebook/cli", "1.2.0", {
				repository: {
					type: "git",
					url: "https://github.com/rolebook-authz/rolebook",
					directory: "packages/cli",
				},
			});
			const root = writeFixture((directory) => {
				put(directory, ".", core);
				put(directory, "packages/cli", cli);
				writeFileSync(
					join(directory, "README.md"),
					example ?? readFileSync(join(import.meta.dir, "../README.md"), "utf8"),
				);
				writeFileSync(join(directory, "bun.lock"), lockFor(core, [["packages/cli", cli]]));
				writeFileSync(
					join(directory, ".changeset/cli-patch.md"),
					renderChangeset([{ name: "@rolebook/cli", type: "patch" }], "A compatible fix."),
				);
			});
			try {
				if (expected === null) {
					const prepared = await prepareRelease(root, join(root, "out"));
					expect(prepared.artifacts?.map((item) => item.name)).toEqual(["@rolebook/cli"]);
					return;
				}
				await expect(prepareRelease(root, join(root, "out"))).rejects.toThrow(`README ${expected}`);
				expect(readdirSync(root)).not.toContain("out");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	test("a caret range keeps a sharing patch from releasing a dependent", async () => {
		const sharing = manifest("@rolebook/sharing", "0.1.0", {
			repository: {
				type: "git",
				url: "https://github.com/rolebook-authz/rolebook",
				directory: "packages/sharing",
			},
			peerDependencies: { "@rolebook/core": "^4.0.0" },
		});
		const adapter = manifest("@rolebook/adapter", "0.1.0", {
			repository: {
				type: "git",
				url: "https://github.com/rolebook-authz/rolebook",
				directory: "packages/adapter",
			},
			peerDependencies: { "@rolebook/sharing": "^0.1.0", "@rolebook/core": "^4.0.0" },
		});
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			put(directory, "packages/adapter", adapter);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [
					["packages/sharing", sharing],
					["packages/adapter", adapter],
				]),
			);
			writeFileSync(
				join(directory, ".changeset/sharing-patch.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "patch" }], "A compatible fix."),
			);
		});
		try {
			const loaded = await loadReleasePlan(root);
			rmSync(loaded.staging, { recursive: true, force: true });
			expect(
				loaded.document.releases.map((item) => [item.name, item.newVersion, item.type]),
			).toEqual([["@rolebook/sharing", "0.1.1", "patch"]]);
			const prepared = await prepareRelease(root, join(root, "out"));
			const packed = prepared.artifacts;
			expect(
				packed?.find((item) => item.name === "@rolebook/sharing")?.ranges["@rolebook/core"],
			).toBe("^4.0.0");
			expect(JSON.stringify(packed)).not.toContain("workspace:");
			const published = JSON.parse(readFileSync(join(root, "out/release-plan.json"), "utf8")) as {
				releases: Array<{ directory: string }>;
			};
			expect(prepared.sourceCommit).toBe(
				execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
			);
			expect(published).toHaveProperty("sourceCommit", prepared.sourceCommit);
			expect(published.releases[0]?.directory).toBe("packages/sharing");
			// A gitignored changeset in the working tree must not affect planning or release.patch.
			rmSync(join(root, "out"), { recursive: true, force: true });
			writeFileSync(join(root, ".gitignore"), ".changeset/local-major.md\n");
			execFileSync("git", ["add", ".gitignore"], { cwd: root });
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.test",
					"commit",
					"-m",
					"ignore local changeset",
				],
				{ cwd: root },
			);
			writeFileSync(
				join(root, ".changeset/local-major.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "major" }], "Ignored local bump."),
			);
			const ignoredRun = await prepareRelease(root, join(root, "out"));
			expect(ignoredRun.releases.map((item) => [item.name, item.newVersion, item.type])).toEqual([
				["@rolebook/sharing", "0.1.1", "patch"],
			]);
			expect(readFileSync(join(root, "out/release.patch"), "utf8")).not.toContain("local-major.md");
			// Untracked or uncommitted edits must be refused so `sourceCommit` matches packed inputs.
			await expect(prepareRelease(root, join(root, "dirty-out"))).rejects.toThrow(
				"uncommitted or untracked changes",
			);
			rmSync(join(root, "out"), { recursive: true, force: true });
			rmSync(join(root, ".changeset/local-major.md"), { force: true });
			put(root, "packages/sharing", { ...sharing, files: ["dist", "internal.txt"] });
			writeFileSync(join(root, "packages/sharing/internal.txt"), "internal");
			execFileSync("git", ["add", "-A"], { cwd: root });
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.test",
					"commit",
					"-m",
					"add unlisted publication file",
				],
				{ cwd: root },
			);
			await expect(prepareRelease(root, join(root, "bad-out"))).rejects.toThrow(
				"internal.txt must not be published",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a sharing minor without an explicit dependent changeset is refused", async () => {
		const sharing = manifest("@rolebook/sharing", "0.1.0", {
			peerDependencies: { "@rolebook/core": "^4.0.0" },
		});
		const adapter = manifest("@rolebook/adapter", "0.1.0", {
			dependencies: { "@rolebook/sharing": "workspace:*" },
			peerDependencies: { "@rolebook/sharing": "^0.1.0" },
		});
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			put(directory, "packages/adapter", adapter);
			writeFileSync(
				join(directory, ".changeset/sharing-minor.md"),
				renderChangeset(
					[{ name: "@rolebook/sharing", type: "minor" }],
					"A breaking adapter change while 0.x.",
				),
			);
		});
		try {
			await expect(loadReleasePlan(root)).rejects.toThrow(
				/explicit minor changeset on @rolebook\/adapter/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an explicit minor updates the peer range and does not publish the staging path", async () => {
		const sharing = manifest("@rolebook/sharing", "0.1.0", {
			repository: {
				type: "git",
				url: "https://github.com/rolebook-authz/rolebook",
				directory: "packages/sharing",
			},
			peerDependencies: { "@rolebook/core": "^4.0.0" },
		});
		const adapter = manifest("@rolebook/adapter", "0.1.0", {
			repository: {
				type: "git",
				url: "https://github.com/rolebook-authz/rolebook",
				directory: "packages/adapter",
			},
			dependencies: { "@rolebook/sharing": "workspace:*" },
			peerDependencies: { "@rolebook/sharing": "^0.1.0", "@rolebook/core": "^4.0.0" },
			publishConfig: { peerDependencies: { "@rolebook/core": "^4.1.0" } },
		});
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			put(directory, "packages/adapter", adapter);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [
					["packages/sharing", sharing],
					["packages/adapter", adapter],
				]),
			);
			writeFileSync(
				join(directory, ".changeset/sharing-minor.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "minor" }], "Breaking while 0.x."),
			);
			writeFileSync(
				join(directory, ".changeset/adapter-minor.md"),
				renderChangeset(
					[
						{ name: "@rolebook/adapter", type: "minor" },
						{ name: "@rolebook/core", type: "minor" },
					],
					"Follow the sharing minor.",
				),
			);
			mkdirSync(join(directory, "node_modules"));
			symlinkSync("package.json", join(directory, "self-link"));
		});
		try {
			const prepared = await prepareRelease(root, join(root, "out"));
			const releases = prepared.releases;
			expect(releases.find((item) => item.name === "@rolebook/sharing")?.newVersion).toBe("0.2.0");
			expect(releases.find((item) => item.name === "@rolebook/adapter")?.newVersion).toBe("0.2.0");
			const adapterManifest = JSON.parse(
				readFileSync(join(root, "out/../packages/adapter/package.json"), "utf8"),
			) as {
				version: string;
				peerDependencies: Record<string, string>;
				dependencies: Record<string, string>;
				repository: { directory: string };
			};
			// The source copy is the fixture itself only after prepare writes the isolated copy's
			// patch. Read the versions from the plan and the patch, which is the reviewable output.
			const patch = readFileSync(join(root, "out/release.patch"), "utf8");
			expect(patch).toContain("packages/adapter/package.json");
			expect(patch).not.toContain("packages/core");
			expect(patch).toContain('"@rolebook/sharing": "workspace:*"');
			expect(adapterManifest.repository.directory).toBe("packages/adapter");
			const artifacts = prepared.artifacts ?? [];
			const applied = spawnSync("git", ["apply", "--check", join(root, "out/release.patch")], {
				cwd: root,
				encoding: "utf8",
			});
			expect(applied.status, `${applied.stdout}\n${applied.stderr}`).toBe(0);
			expect(readdirSync(join(root, "out/tarballs")).some((file) => file.endsWith(".tgz"))).toBe(
				true,
			);
			expect(artifacts.some((item) => item.ranges["@rolebook/sharing"] === "^0.2.0")).toBe(true);
			expect(
				artifacts.find((item) => item.name === "@rolebook/adapter")?.ranges["@rolebook/core"],
			).toBe("^4.1.0");
			expect(JSON.stringify(artifacts)).not.toContain("workspace:");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a packed peer range that excludes the dependency fails after the build", async () => {
		const sharing = manifest("@rolebook/sharing", "0.1.0", {
			peerDependencies: { "@rolebook/core": "^4.0.0" },
			scripts: {
				build:
					'mkdir -p dist && printf \'export {}\\n\' > dist/index.js && bun -e \'const fs=require("node:fs"); const manifest=JSON.parse(fs.readFileSync("package.json","utf8")); manifest.peerDependencies["@rolebook/core"]="^9.0.0"; fs.writeFileSync("package.json", JSON.stringify(manifest));\'',
			},
		});
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [["packages/sharing", sharing]]),
			);
			writeFileSync(
				join(directory, ".changeset/sharing-patch.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "patch" }], "A compatible fix."),
			);
		});
		try {
			await expect(prepareRelease(root, join(root, "out"))).rejects.toThrow(/excludes 4\.0\.0/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a staged tarball without a required publication file is refused", async () => {
		const corpus = requiredPublicationFiles["packages/query-testkit"] ?? [];
		expect(corpus).toContain("fixtures/broken/stale-authority.ts");
		const testkit = manifest("@rolebook/query-testkit", "1.0.0", {
			files: ["dist", "fixtures", "NOTICE"],
			peerDependencies: { "@rolebook/core": "^4.0.0" },
		});
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/query-testkit", testkit);
			// The corpus without stale-authority.ts: every other file is allowed and present.
			for (const file of corpus.filter((path) => !path.endsWith("/stale-authority.ts"))) {
				mkdirSync(join(directory, "packages/query-testkit/fixtures/broken"), { recursive: true });
				writeFileSync(join(directory, "packages/query-testkit", file), "export {};\n");
			}
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [["packages/query-testkit", testkit]]),
			);
			writeFileSync(
				join(directory, ".changeset/testkit-patch.md"),
				renderChangeset([{ name: "@rolebook/query-testkit", type: "patch" }], "A fix."),
			);
		});
		try {
			await expect(prepareRelease(root, join(root, "out"))).rejects.toThrow(
				"fixtures/broken/stale-authority.ts is missing from the @rolebook/query-testkit tarball",
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("prepare builds Core and unreleased dependencies first, against the copy", async () => {
		// Each stub build fails unless its workspace dependencies' dist exists where Node would
		// resolve it. Alphabetical order would build client before sharing, never build Core or the
		// unreleased http package, and links back to the source checkout would find no dist at all.
		const requires = (...paths: string[]) =>
			`${paths.map((path) => `test -f node_modules/${path}/dist/index.js`).join(" && ")} && mkdir -p dist && printf 'export {}\\n' > dist/index.js`;
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const sharing = manifest("@rolebook/sharing", "0.1.0", {
			peerDependencies: { "@rolebook/core": "^4.0.0" },
			scripts: { build: requires("@rolebook/core") },
		});
		const http = manifest("@rolebook/http", "0.1.0", {
			peerDependencies: { "@rolebook/sharing": "^0.1.0" },
			scripts: { build: requires("@rolebook/sharing") },
		});
		const client = manifest("@rolebook/client", "0.1.0", {
			peerDependencies: { "@rolebook/http": "^0.1.0", "@rolebook/sharing": "^0.1.0" },
			scripts: { build: requires("@rolebook/http", "@rolebook/sharing", "@rolebook/core") },
		});
		const link = (root: string, from: string, target: string) => {
			mkdirSync(join(root, from, ".."), { recursive: true });
			symlinkSync(target, join(root, from));
		};
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			put(directory, "packages/http", http);
			put(directory, "packages/client", client);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [
					["packages/sharing", sharing],
					["packages/http", http],
					["packages/client", client],
				]),
			);
			// The layout bun install leaves behind, including the installed copy of the root package.
			mkdirSync(
				join(directory, "node_modules/.bun/@rolebook+core@root/node_modules/@rolebook/core"),
				{ recursive: true },
			);
			const installedRoot =
				"../../../../node_modules/.bun/@rolebook+core@root/node_modules/@rolebook/core";
			link(directory, "packages/sharing/node_modules/@rolebook/core", installedRoot);
			link(directory, "packages/http/node_modules/@rolebook/sharing", "../../../sharing");
			link(directory, "packages/client/node_modules/@rolebook/http", "../../../http");
			link(directory, "packages/client/node_modules/@rolebook/sharing", "../../../sharing");
			link(directory, "packages/client/node_modules/@rolebook/core", installedRoot);
			link(directory, "packages/client/node_modules/@types/fixture", "../../../../README.md");
			mkdirSync(join(directory, "packages/client/node_modules/left-pad"), { recursive: true });
			writeFileSync(join(directory, "README.md"), "fixture\n");
			writeFileSync(
				join(directory, ".changeset/patches.md"),
				renderChangeset(
					[
						{ name: "@rolebook/client", type: "patch" },
						{ name: "@rolebook/sharing", type: "patch" },
					],
					"Compatible fixes.",
				),
			);
		});
		try {
			expect(releaseBuildOrder(root, ["@rolebook/client", "@rolebook/sharing"])).toEqual([
				".",
				"packages/sharing",
				"packages/http",
				"packages/client",
			]);
			expect(() => releaseBuildOrder(root, ["@rolebook/missing"])).toThrow(
				/no workspace build order[\s\S]*Unknown package @rolebook\/missing/,
			);
			const prepared = await prepareRelease(root, join(root, "out"));
			expect(prepared.artifacts?.map((item) => item.name)).toEqual([
				"@rolebook/sharing",
				"@rolebook/client",
			]);
			// The source checkout is never built.
			for (const directory of [".", "packages/sharing", "packages/http", "packages/client"]) {
				expect(readdirSync(join(root, directory)).includes("dist")).toBe(false);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a dependency-only patch of a 0.x package stays on 0.x", async () => {
		const library = manifest("@rolebook/http", "0.1.0");
		const consumer = manifest("@rolebook/client", "0.1.0", {
			dependencies: { "@rolebook/http": "0.1.0" },
		});
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/http", library);
			put(directory, "packages/client", consumer);
			writeFileSync(
				join(directory, ".changeset/http-patch.md"),
				renderChangeset([{ name: "@rolebook/http", type: "patch" }], "A compatible fix."),
			);
		});
		try {
			const loaded = await loadReleasePlan(root);
			rmSync(loaded.staging, { recursive: true, force: true });
			const client = loaded.document.releases.find((item) => item.name === "@rolebook/client");
			expect(client?.type).toBe("patch");
			expect(client?.explicit).toBe(false);
			expect(client?.newVersion).toBe("0.1.1");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("query consumer staging uses the explicit Core bump and leaves the original package alone", async () => {
		const selected = new Set(["@rolebook/query-postgres"]);
		const root = writeFixture((dir) => {
			put(dir, ".", manifest("@rolebook/core", "1.0.0", { workspaces: ["packages/*"] }));
			put(
				dir,
				"packages/query-postgres",
				manifest("@rolebook/query-postgres", "1.0.0", {
					peerDependencies: { "@rolebook/core": "^1.1.0" },
				}),
			);
		});
		try {
			await expect(queryCoreVersion(root, selected)).rejects.toThrow(/excludes 1.0.0/);
			// A workspace link alone supplies no concrete peer version for npm.
			put(
				root,
				"packages/query-postgres",
				manifest("@rolebook/query-postgres", "1.0.0", {
					peerDependencies: { "@rolebook/core": "workspace:*" },
				}),
			);
			await expect(queryCoreVersion(root, selected)).rejects.toThrow(/Missing planned Core peer/);
			put(
				root,
				"packages/query-postgres",
				manifest("@rolebook/query-postgres", "1.0.0", {
					peerDependencies: { "@rolebook/core": "^1.1.0" },
				}),
			);
			writeFileSync(
				join(root, ".changeset/core.md"),
				renderChangeset([{ name: "@rolebook/core", type: "minor" }], "Add query analysis."),
			);
			expect(await queryCoreVersion(root, selected)).toBe("1.1.0");
			const archive = join(root, "original.tgz");
			put(root, "package", manifest("@rolebook/core", "1.0.0"));
			execFileSync("tar", ["-czf", archive, "-C", root, "package"]);
			const original = readFileSync(archive);
			const staged = stageCorePeer(archive, "1.1.0");
			const packed = JSON.parse(
				execFileSync("tar", ["-xOf", staged, "package/package.json"], { encoding: "utf8" }),
			);
			expect(packed).toEqual(manifest("@rolebook/core", "1.1.0"));
			expect(readFileSync(archive)).toEqual(original);
			expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe("1.0.0");
			put(root, ".", manifest("@rolebook/core", "1.1.0", { workspaces: ["packages/*"] }));
			expect(await queryCoreVersion(root, selected)).toBeUndefined();
			put(root, "package", manifest("@rolebook/query-testkit", "1.0.0"));
			const other = join(root, "wrong.tgz");
			execFileSync("tar", ["-czf", other, "-C", root, "package"]);
			expect(() => stageCorePeer(other, "1.1.0")).toThrow("Expected a Core archive");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a deferred feature cannot ship in a pending initial release", async () => {
		const root = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "1.0.0", { workspaces: ["packages/*"] }));
			put(directory, "packages/query-postgres", manifest("@rolebook/query-postgres", "1.0.0"));
			writeFileSync(
				join(directory, ".changeset/initial.md"),
				renderChangeset(
					[{ name: "@rolebook/query-postgres", type: "none" }],
					"initial: checked lists",
				),
			);
			writeFileSync(
				join(directory, ".changeset/database.md"),
				renderChangeset([], "defer: database mode requires the checked-only release"),
			);
		});
		try {
			const loaded = await loadReleasePlan(root);
			rmSync(loaded.staging, { recursive: true, force: true });
			expect(loaded.document.refused).toContain("database mode requires the checked-only release");
			await expect(prepareRelease(root, join(root, "out"))).rejects.toThrow(
				/database mode requires/,
			);
			expect(readdirSync(root)).not.toContain("out");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an initial publication keeps the selected version", async () => {
		const rootManifest = manifest("@rolebook/core", "4.0.0", {
			workspaces: ["packages/*"],
			repository: { type: "git", url: "https://github.com/rolebook-authz/rolebook" },
		});
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			writeFileSync(
				join(directory, ".changeset/initial.md"),
				renderChangeset(
					[{ name: "@rolebook/core", type: "none" }],
					"initial: publish the selected 4.0.0",
				),
			);
		});
		try {
			const loaded = await loadReleasePlan(root);
			rmSync(loaded.staging, { recursive: true, force: true });
			expect(loaded.document.releases).toEqual([
				expect.objectContaining({
					name: "@rolebook/core",
					directory: ".",
					oldVersion: "4.0.0",
					newVersion: "4.0.0",
					initial: true,
				}),
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("successive releases keep earlier changelog sections for Core and workspace packages", async () => {
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const sqlite = manifest("@rolebook/sharing-sqlite", "2.0.0");
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing-sqlite", sqlite);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [["packages/sharing-sqlite", sqlite]]),
			);
		});
		const out = mkdtempSync(join(tmpdir(), "rolebook-release-out-"));
		const commit = (message: string) => {
			execFileSync("git", ["add", "."], { cwd: root });
			execFileSync(
				"git",
				[
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.test",
					"commit",
					"-qm",
					message,
				],
				{ cwd: root },
			);
		};
		// Prepares a release from a committed changeset and commits the patch it produced.
		const ship = async (label: string) => {
			writeFileSync(
				join(root, `.changeset/${label}.md`),
				renderChangeset(
					[
						{ name: "@rolebook/core", type: "minor" },
						{ name: "@rolebook/sharing-sqlite", type: "patch" },
					],
					`The ${label} change.`,
				),
			);
			commit(`Add the ${label} changeset`);
			await prepareRelease(root, join(out, label));
			execFileSync("git", ["apply", join(out, label, "release.patch")], { cwd: root });
			commit(`Release ${label}`);
		};
		const changelog = (directory: string) =>
			readFileSync(join(root, directory, "CHANGELOG.md"), "utf8");
		const headings = (directory: string) => changelog(directory).match(/^##? .+$/gm);
		try {
			// The first release starts without any changelog.
			for (const directory of [".", "packages/sharing-sqlite"])
				expect(existsSync(join(root, directory, "CHANGELOG.md"))).toBe(false);
			await ship("first");
			expect(headings(".")).toEqual(["# @rolebook/core", "## 4.1.0"]);
			expect(headings("packages/sharing-sqlite")).toEqual([
				"# @rolebook/sharing-sqlite",
				"## 2.0.1",
			]);

			await ship("second");
			expect(headings(".")).toEqual(["# @rolebook/core", "## 4.2.0", "## 4.1.0"]);
			expect(headings("packages/sharing-sqlite")).toEqual([
				"# @rolebook/sharing-sqlite",
				"## 2.0.2",
				"## 2.0.1",
			]);
			for (const directory of [".", "packages/sharing-sqlite"]) {
				expect(changelog(directory)).toContain("The first change.");
				expect(changelog(directory)).toContain("The second change.");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("a changelog names updated dependencies once and keeps every note and older section", async () => {
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const http = manifest("@rolebook/http", "1.2.0");
		const server = manifest("@rolebook/server", "1.3.0", {
			dependencies: { "@rolebook/http": "workspace:*" },
		});
		// Only its dependencies change, so the planner derives its patch release.
		const client = manifest("@rolebook/client", "1.1.0", {
			dependencies: { "@rolebook/http": "workspace:*", "@rolebook/server": "workspace:*" },
		});
		const packages = [
			["packages/http", http],
			["packages/server", server],
			["packages/client", client],
		] as [string, Record<string, unknown>][];
		// An older release wrote this section with the default generator. It has to stay as it is.
		const history =
			"## 1.3.0\n\n### Patch Changes\n\n- Updated dependencies\n- Updated dependencies\n- Updated dependencies\n  - @rolebook/http@1.2.0\n";
		const notes = [
			[
				"one",
				"minor",
				"Add a header.\n\n  - A nested point.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```",
			],
			["two", "patch", "Fix a header."],
			["three", "patch", "- Updated dependencies"],
		] as const;
		const root = writeFixture((directory) => {
			// Exercise the real relative import from a staged copy, with and without updates.
			writeFileSync(join(directory, ".changeset/config.json"), config);
			copyFileSync(
				join(repo, ".changeset/changelog.ts"),
				join(directory, ".changeset/changelog.ts"),
			);
			put(directory, ".", rootManifest);
			for (const [path, body] of packages) put(directory, path, body);
			writeFileSync(join(directory, "bun.lock"), lockFor(rootManifest, packages));
			writeFileSync(
				join(directory, "packages/server/CHANGELOG.md"),
				`# @rolebook/server\n\n${history}`,
			);
			for (const [id, type, summary] of notes)
				writeFileSync(
					join(directory, `.changeset/${id}.md`),
					renderChangeset([{ name: "@rolebook/http", type }], summary),
				);
			for (const id of ["four", "five"])
				writeFileSync(
					join(directory, `.changeset/${id}.md`),
					renderChangeset([{ name: "@rolebook/server", type: "patch" }], `Server note ${id}.`),
				);
		});
		const out = mkdtempSync(join(tmpdir(), "rolebook-release-out-"));
		try {
			await prepareRelease(root, out);
			execFileSync("git", ["apply", join(out, "release.patch")], { cwd: root });
			const changelog = (name: string) =>
				readFileSync(join(root, "packages", name, "CHANGELOG.md"), "utf8");
			// Changesets lists dependencies in changeset discovery order, which varies by filesystem.
			const clientLog = changelog("client");
			const header =
				"# @rolebook/client\n\n## 1.1.1\n\n### Patch Changes\n\n- Updated dependencies\n";
			expect(clientLog).toStartWith(header);
			expect(clientLog).toEndWith("\n");
			expect(clientLog.slice(header.length, -1).split("\n").sort()).toEqual([
				"  - @rolebook/http@1.3.0",
				"  - @rolebook/server@1.3.1",
			]);
			const [current = "", older] = changelog("server").split(/(?=## 1\.3\.0\n)/);
			expect(older).toBe(history);
			expect(current.match(/^- Updated dependencies$/gm)).toHaveLength(1);
			expect(current).toContain("- Updated dependencies\n  - @rolebook/http@1.3.0\n");
			for (const id of ["four", "five"]) expect(current).toContain(`- Server note ${id}.`);
			// A note is kept word for word, also one that looks like the generated heading.
			const own = changelog("http");
			expect(own).toContain(
				"- Add a header.\n  \n    - A nested point.\n  \n  ```ts\n  const a = 1;\n  \n  const b = 2;\n  ```",
			);
			expect(own).toContain("- Fix a header.");
			expect(own).toContain("- - Updated dependencies");
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("staging copies the changelogs that exist and skips the rest", async () => {
		const root = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			put(directory, "packages/sharing", manifest("@rolebook/sharing", "0.1.0"));
			put(directory, "packages/client", manifest("@rolebook/client", "0.1.0"));
			writeFileSync(join(directory, "CHANGELOG.md"), "# @rolebook/core\n");
			writeFileSync(join(directory, "packages/sharing/CHANGELOG.md"), "# @rolebook/sharing\n");
		});
		const staged = mkdtempSync(join(tmpdir(), "rolebook-release-stage-"));
		try {
			await stageReleaseWorkspace(root, staged);
			const read = (name: string) =>
				readFileSync(join(staged, "packages", name, "CHANGELOG.md"), "utf8");
			expect(read("core")).toBe("# @rolebook/core\n");
			expect(read("sharing")).toBe("# @rolebook/sharing\n");
			expect(existsSync(join(staged, "packages/client/package.json"))).toBe(true);
			expect(existsSync(join(staged, "packages/client/CHANGELOG.md"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(staged, { recursive: true, force: true });
		}
	});

	test("staging refuses symlinked and non-regular changelogs", async () => {
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const sharing = manifest("@rolebook/sharing", "0.1.0");
		const liveSymlinkRoot = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [["packages/sharing", sharing]]),
			);
			writeFileSync(join(directory, "packages/sharing/HISTORY.md"), "# @rolebook/sharing\n");
			symlinkSync("HISTORY.md", join(directory, "packages/sharing/CHANGELOG.md"));
			writeFileSync(
				join(directory, ".changeset/sharing.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "patch" }], "A sharing fix."),
			);
		});
		const danglingRoot = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			symlinkSync("missing.md", join(directory, "packages/sharing/CHANGELOG.md"));
		});
		const dirRoot = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			mkdirSync(join(directory, "CHANGELOG.md"));
		});
		const staged = mkdtempSync(join(tmpdir(), "rolebook-release-stage-"));
		const out = mkdtempSync(join(tmpdir(), "rolebook-release-out-"));
		try {
			await expect(stageReleaseWorkspace(liveSymlinkRoot, staged)).rejects.toThrow(
				/release plan refused: packages\/sharing\/CHANGELOG\.md must be a regular file/,
			);
			await expect(prepareRelease(liveSymlinkRoot, out)).rejects.toThrow(
				/release plan refused: packages\/sharing\/CHANGELOG\.md must be a regular file/,
			);
			await expect(stageReleaseWorkspace(danglingRoot, staged)).rejects.toThrow(
				/release plan refused: packages\/sharing\/CHANGELOG\.md must be a regular file/,
			);
			await expect(stageReleaseWorkspace(dirRoot, staged)).rejects.toThrow(
				/release plan refused: CHANGELOG\.md must be a regular file/,
			);
		} finally {
			rmSync(liveSymlinkRoot, { recursive: true, force: true });
			rmSync(danglingRoot, { recursive: true, force: true });
			rmSync(dirRoot, { recursive: true, force: true });
			rmSync(staged, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("an initial publication does not create a changelog", async () => {
		const rootManifest = manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] });
		const sharing = manifest("@rolebook/sharing", "0.1.0");
		const root = writeFixture((directory) => {
			put(directory, ".", rootManifest);
			put(directory, "packages/sharing", sharing);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(rootManifest, [["packages/sharing", sharing]]),
			);
			writeFileSync(
				join(directory, ".changeset/initial.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "none" }], "initial: publish 0.1.0"),
			);
			writeFileSync(
				join(directory, ".changeset/core.md"),
				renderChangeset([{ name: "@rolebook/core", type: "minor" }], "A Core feature."),
			);
		});
		const out = mkdtempSync(join(tmpdir(), "rolebook-release-out-"));
		try {
			const prepared = await prepareRelease(root, out);
			expect(prepared.releases.find((item) => item.name === "@rolebook/sharing")?.initial).toBe(
				true,
			);
			execFileSync("git", ["apply", join(out, "release.patch")], { cwd: root });
			expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toContain("## 4.1.0");
			expect(existsSync(join(root, "packages/sharing/CHANGELOG.md"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
			rmSync(out, { recursive: true, force: true });
		}
	});

	test("a major changeset on a 0.x package is refused", () => {
		expect(() =>
			reviewReleasePlan(
				[
					release({
						name: "@rolebook/sharing",
						oldVersion: "0.1.0",
						newVersion: "1.0.0",
						type: "major",
						explicit: true,
					}),
				],
				new Map(),
			),
		).toThrow(/minor changeset/);
	});

	test("an initial publication cannot also change the version", () => {
		expect(() =>
			reviewReleasePlan(
				[
					release({
						name: "@rolebook/core",
						oldVersion: "4.0.0",
						newVersion: "4.0.1",
						type: "patch",
						initial: true,
						explicit: true,
					}),
				],
				new Map(),
			),
		).toThrow(/must stay 4\.0\.0/);
	});

	test("a peer range that excludes the released version is refused on its own", () => {
		const manifests = new Map([
			[
				"@rolebook/adapter",
				{
					name: "@rolebook/adapter",
					version: "0.1.0",
					peerDependencies: { "@rolebook/sharing": "^0.1.0" },
				},
			],
		]);
		expect(() =>
			reviewReleasePlan(
				[
					release({
						name: "@rolebook/sharing",
						oldVersion: "0.1.0",
						newVersion: "0.2.0",
						type: "minor",
						explicit: true,
					}),
					release({
						name: "@rolebook/adapter",
						oldVersion: "0.1.0",
						newVersion: "0.2.0",
						type: "minor",
						explicit: true,
					}),
				],
				manifests,
			),
		).toThrow(/excludes 0\.2\.0/);
	});

	test("review rejects a peer range that excludes the released version and a 0.x jump to 1.0.0", () => {
		const manifests = new Map([
			[
				"@rolebook/adapter",
				{
					name: "@rolebook/adapter",
					version: "0.1.0",
					peerDependencies: { "@rolebook/sharing": "^0.1.0" },
				},
			],
		]);
		expect(() =>
			reviewReleasePlan(
				[
					release({
						name: "@rolebook/sharing",
						oldVersion: "0.1.0",
						newVersion: "0.2.0",
						type: "minor",
						explicit: true,
					}),
					release({
						name: "@rolebook/adapter",
						oldVersion: "0.1.0",
						newVersion: "1.0.0",
						type: "patch",
						explicit: false,
					}),
				],
				manifests,
			),
		).toThrow(/promoted @rolebook\/adapter/);
		expect(rangeCovers("^0.1.0", "0.1.1")).toBe(true);
		expect(rangeCovers("^0.1.0", "0.2.0")).toBe(false);
		expect(rangeCovers("workspace:*", "0.2.0")).toBe(true);
		const original = {
			name: "adapter",
			version: "0.1.0",
			dependencies: { "@rolebook/sharing": "workspace:*" },
		};
		const updated = {
			name: "adapter",
			version: "0.2.0",
			dependencies: { "@rolebook/sharing": "^0.2.0" },
		};
		expect(preserveWorkspaceRanges(original, updated).dependencies).toEqual({
			"@rolebook/sharing": "workspace:*",
		});
	});

	test("authoring, staging, and lock edges fail closed", async () => {
		const root = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			put(directory, "packages/sharing", manifest("@rolebook/sharing", "0.1.0"));
			put(directory, "packages/clone", manifest("@rolebook/sharing", "0.1.0"));
		});
		try {
			await expect(discoverReleasePackages(root)).rejects.toThrow(/declared in both/);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		const bare = writeFixture((directory) => {
			writeFileSync(join(directory, "package.json"), "{}\n");
		});
		try {
			await expect(discoverReleasePackages(bare)).rejects.toThrow(/needs a name and version/);
		} finally {
			rmSync(bare, { recursive: true, force: true });
		}
		const single = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0"));
			writeFileSync(join(directory, "bun.lock"), "{}\n");
		});
		const staged = join(single, "stage");
		try {
			const result = await stageReleaseWorkspace(single, staged);
			expect(result.seesRoot).toBe(true);
			expect(readFileSync(join(staged, "bun.lock"), "utf8")).toBe("{}\n");
		} finally {
			rmSync(single, { recursive: true, force: true });
		}
		const author = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			put(directory, "packages/sharing", manifest("@rolebook/sharing", "0.1.0"));
		});
		try {
			const written = await authorChangeset(author, {
				releases: [{ name: "@rolebook/sharing", type: "patch" }],
				summary: "A compatible fix.",
			});
			expect(readFileSync(written, "utf8")).toContain("@rolebook/sharing");
			await expect(
				authorChangeset(author, {
					releases: [{ name: "missing", type: "patch" }],
					summary: "no such package",
				}),
			).rejects.toThrow(/not in the staged package inventory/);
		} finally {
			rmSync(author, { recursive: true, force: true });
		}
		const noChangeset = mkdtempSync(join(tmpdir(), "rolebook-release-"));
		put(noChangeset, ".", manifest("@rolebook/core", "4.0.0"));
		await expect(stageReleaseWorkspace(noChangeset, join(noChangeset, "stage"))).rejects.toThrow(
			/\.changeset is missing/,
		);
		rmSync(noChangeset, { recursive: true, force: true });
		expect(() =>
			splitInitialChangesets([
				{
					id: "mixed",
					summary: "initial: first",
					releases: [{ name: "@rolebook/core", type: "patch" }],
				},
			]),
		).toThrow(/cannot also bump/);
		expect(() =>
			reviewReleasePlan(
				[
					release({
						name: "@rolebook/client",
						oldVersion: "0.1.0",
						newVersion: "0.1.1",
						type: "patch",
						explicit: false,
						peerUpdates: { "@rolebook/sharing": "^0.1.1" },
					}),
				],
				new Map([
					[
						"@rolebook/client",
						{
							name: "@rolebook/client",
							version: "0.1.0",
							peerDependencies: { "@rolebook/sharing": "^0.1.0" },
						},
					],
					["@rolebook/sharing", { name: "@rolebook/sharing", version: "0.1.1" }],
				]),
			),
		).toThrow(/without an explicit minor changeset/);
		expect(
			manifestForPlan(
				{
					name: "@rolebook/client",
					version: "0.1.0",
					peerDependencies: { "@rolebook/sharing": "workspace:*" },
				},
				release({
					name: "@rolebook/client",
					oldVersion: "0.1.0",
					newVersion: "0.1.1",
					type: "patch",
					peerUpdates: { "@rolebook/sharing": "^0.1.1" },
				}),
			).peerDependencies,
		).toEqual({ "@rolebook/sharing": "workspace:*" });
		expect(gitDiff("/no/such/left", "/no/such/right", "missing")).toBe("");
		const savedPath = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			expect(() =>
				gitDiff(join(repo, "package.json"), join(repo, "README.md"), "package.json"),
			).toThrow(/git diff failed/);
		} finally {
			process.env.PATH = savedPath;
		}
		expect(() => updateLockMetadata("{}\n", "packages/missing", "0.1.1")).toThrow(/no workspace/);
		const noVersion = `${JSON.stringify({ workspaces: { "packages/sharing": { name: "@rolebook/sharing" } } }, null, 2)}\n`;
		expect(() => updateLockMetadata(noVersion, "packages/sharing", "0.1.1")).toThrow(/no version/);
		expect(() =>
			assertRolebookIsVisible(new Set(), [
				{ name: "@rolebook/core", from: ".", staged: "packages/core" },
			]),
		).toThrow(/did not put @rolebook\/core/);
		expect(() =>
			assertPublishedRanges(
				"@rolebook/sharing",
				{
					name: "@rolebook/sharing",
					version: "0.1.0",
					dependencies: { "@rolebook/core": "workspace:*" },
				},
				new Map(),
			),
		).toThrow(/workspace:\*/);
		const empty = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
		});
		try {
			const prepared = await prepareRelease(empty, join(empty, "out"));
			expect(prepared.releases).toEqual([]);
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
		const failingBuild = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			put(
				directory,
				"packages/sharing",
				manifest("@rolebook/sharing", "0.1.0", { scripts: { build: "exit 1" } }),
			);
			writeFileSync(
				join(directory, "bun.lock"),
				lockFor(manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }), [
					["packages/sharing", manifest("@rolebook/sharing", "0.1.0")],
				]),
			);
			writeFileSync(
				join(directory, ".changeset/sharing-patch.md"),
				renderChangeset([{ name: "@rolebook/sharing", type: "patch" }], "A compatible fix."),
			);
		});
		try {
			await expect(prepareRelease(failingBuild, join(failingBuild, "out"))).rejects.toThrow(
				/build failed/,
			);
		} finally {
			rmSync(failingBuild, { recursive: true, force: true });
		}
		expect(() =>
			assertMappedManifest(
				{ name: "@rolebook/core", version: "4.0.0", repository: { directory: "." } },
				{ name: "@rolebook/core", version: "4.0.0", repository: { directory: "packages/core" } },
			),
		).toThrow(/repository.directory/);
		const mixed = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			writeFileSync(
				join(directory, ".changeset/initial.md"),
				renderChangeset([{ name: "@rolebook/core", type: "none" }], "initial: selected 4.0.0"),
			);
			writeFileSync(
				join(directory, ".changeset/bump.md"),
				renderChangeset([{ name: "@rolebook/core", type: "patch" }], "Also a fix."),
			);
		});
		try {
			await expect(loadReleasePlan(mixed)).rejects.toThrow(/combined with a version bump/);
		} finally {
			rmSync(mixed, { recursive: true, force: true });
		}
		const unknownInitial = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			writeFileSync(
				join(directory, ".changeset/initial.md"),
				renderChangeset([{ name: "missing", type: "none" }], "initial: missing package"),
			);
		});
		try {
			await expect(loadReleasePlan(unknownInitial)).rejects.toThrow(/is not mapped/);
		} finally {
			rmSync(unknownInitial, { recursive: true, force: true });
		}
		const badConfig = writeFixture((directory) => {
			put(directory, ".", manifest("@rolebook/core", "4.0.0", { workspaces: ["packages/*"] }));
			writeFileSync(
				join(directory, ".changeset/config.json"),
				JSON.stringify({ ...JSON.parse(config), access: "nope" }),
			);
		});
		try {
			await expect(loadReleasePlan(badConfig)).rejects.toThrow(/release plan refused/);
		} finally {
			rmSync(badConfig, { recursive: true, force: true });
		}
	});

	test("lock metadata replaces only the released workspace version", () => {
		const text = `${JSON.stringify(
			{
				lockfileVersion: 1,
				workspaces: {
					"packages/sharing": { name: "@rolebook/sharing", version: "0.1.0" },
					"packages/client": { name: "@rolebook/client", version: "0.1.0" },
				},
			},
			null,
			2,
		)}\n`;
		const next = updateLockMetadata(text, "packages/sharing", "0.1.1");
		expect(next).toContain('"version": "0.1.1"');
		expect(next).toContain('"packages/client"');
		expect(next).toMatch(/"packages\/client": \{[^}]*"version": "0\.1\.0"/s);
	});
});

test("the AI engine is packed after its guards, and before every adapter and the CLI", () => {
	const names = ["cli", "mcp", "vercel-ai-sdk", "ai", "tanstack-ai", "sharing", "guardrails"];
	const releases = [...names.map((name) => `packages/${name}`), "."].map((directory) => ({
		name: directory === "." ? "@rolebook/core" : `@rolebook/${directory.split("/")[1]}`,
		directory,
		type: "none" as const,
		oldVersion: "1.0.0",
		peerUpdates: {},
	}));
	const build = releaseBuildOrder(
		join(import.meta.dir, ".."),
		releases.map(({ name }) => name),
	);
	const order = releasePackOrder(releases, build).map(({ name }) => name);
	const engine = order.indexOf("@rolebook/ai");
	expect(order.slice(0, engine).sort()).toEqual([
		"@rolebook/core",
		"@rolebook/guardrails",
		"@rolebook/sharing",
	]);
	expect(order.slice(engine + 1, -1).sort()).toEqual([
		"@rolebook/mcp",
		"@rolebook/tanstack-ai",
		"@rolebook/vercel-ai-sdk",
	]);
	expect(order.at(-1)).toBe("@rolebook/cli");
});

test("each publication prefix containing the new CLI includes its recipe releases", () => {
	const build = [
		"sharing-sqlite",
		"teams",
		"better-auth",
		"cli",
		"sharing-clerk",
		"sharing-workos",
	];
	const adapter = "@rolebook/sharing-sqlite";
	const releases = build.map((directory) => ({
		name: `@rolebook/${directory}`,
		directory,
		type: directory === "sharing-sqlite" ? ("major" as const) : ("minor" as const),
		oldVersion: "1.2.1",
		peerUpdates: { [adapter]: "^1.0.0 || ^2.0.0" },
	}));
	const packed = releasePackOrder(releases.slice().reverse(), build).map((item) => item.directory);
	expect(packed).toEqual([
		"teams",
		"better-auth",
		"sharing-clerk",
		"sharing-workos",
		"sharing-sqlite",
		"cli",
	]);
	// A companion requiring the new major must stay after the adapter.
	const incompatible = releases.map((release) =>
		release.directory === "teams" ? { ...release, peerUpdates: { [adapter]: "^2.0.0" } } : release,
	);
	expect(releasePackOrder(incompatible, build).map((item) => item.directory)).toEqual([
		...build.filter((name) => name !== "cli"),
		"cli",
	]);
	for (let length = 1; length <= packed.length; length++) {
		const prefix = packed.slice(0, length);
		if (prefix.includes("cli")) expect(prefix).toEqual(expect.arrayContaining(build));
	}
	expect(packed.at(-1)).toBe("cli");
});
