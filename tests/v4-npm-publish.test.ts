import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	assertMinimumVersions,
	assertNoAuthTokens,
	classifyRegistryIntegrityLookup,
	type CommandResult,
	EXPECTED_REPOSITORY_URL,
	FINAL_VERIFICATION_RESERVE_MS,
	normalizeRepositoryUrl,
	parseCliArgs,
	parseSemver,
	publishRelease,
	runNpmCommand,
	satisfiesCaret,
	sha256Hex,
	sriSha512,
	VERIFICATION_BUDGET_MS,
	verifyReleaseArtifacts,
} from "../.github/scripts/npm-publish.js";

const COMMIT = "d97a21c543934e1f608375e5d11cf9bc6d361b0f";

function makeFixtureRelease(
	packages: readonly {
		readonly name: string;
		readonly version: string;
		readonly manifestOverrides?: Record<string, unknown>;
	}[],
	overrides?: {
		readonly sourceCommit?: string;
		readonly tamperPatch?: boolean;
		readonly tamperTarball?: boolean;
		readonly filePath?: string;
		readonly planOverrides?: Record<string, unknown>;
		readonly omitPlan?: boolean;
		readonly omitPatch?: boolean;
		readonly removeTarball?: boolean;
	},
): { readonly dir: string; readonly integrities: Map<string, string> } {
	const dir = mkdtempSync(join(tmpdir(), "rolebook-npm-publish-"));
	const tarballsDir = join(dir, "tarballs");
	mkdirSync(tarballsDir, { recursive: true });
	const patch = "diff --git a/x b/x\n";
	if (!overrides?.omitPatch) writeFileSync(join(dir, "release.patch"), patch);
	const integrities = new Map<string, string>();
	const releases = [];
	const artifacts = [];
	for (const pkg of packages) {
		const staging = mkdtempSync(join(tmpdir(), "rolebook-npm-pkg-"));
		const packageDir = join(staging, "package");
		mkdirSync(packageDir, { recursive: true });
		const manifest = {
			name: pkg.name,
			version: pkg.version,
			publishConfig: { access: "public", provenance: true },
			repository: { type: "git", url: EXPECTED_REPOSITORY_URL },
			...pkg.manifestOverrides,
		};
		writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest, null, "\t"));
		const filename = `${pkg.name.replace(/^@/, "").replace(/\//g, "-")}-${pkg.version}.tgz`;
		const tarballPath = join(tarballsDir, filename);
		execFileSync("tar", ["-czf", tarballPath, "-C", staging, "package"]);
		rmSync(staging, { recursive: true, force: true });
		const bytes = readFileSync(tarballPath);
		const sha256 = sha256Hex(bytes);
		integrities.set(`${pkg.name}@${pkg.version}`, sriSha512(bytes));
		if (overrides?.tamperTarball) {
			writeFileSync(tarballPath, Buffer.concat([bytes, Buffer.from("tampered")]));
		}
		if (overrides?.removeTarball) rmSync(tarballPath, { force: true });
		releases.push({
			name: pkg.name,
			directory: pkg.name === "@rolebook/core" ? "." : `packages/${pkg.name.split("/")[1]}`,
			type: "none",
			oldVersion: pkg.version,
			newVersion: pkg.version,
			initial: true,
		});
		artifacts.push({
			name: pkg.name,
			sha256,
			file: overrides?.filePath ?? `tarballs/${filename}`,
		});
	}
	const plan = {
		schemaVersion: 1,
		sourceCommit: overrides?.sourceCommit ?? COMMIT,
		patchSha256: overrides?.tamperPatch ? "0".repeat(64) : sha256Hex(Buffer.from(patch)),
		releases,
		artifacts,
		...overrides?.planOverrides,
	};
	if (!overrides?.omitPlan) {
		writeFileSync(join(dir, "release-plan.json"), JSON.stringify(plan, null, "\t"));
	}
	return { dir, integrities };
}

describe("npm-publish verifier and runner", () => {
	test("rejects ambient npm auth tokens so OIDC cannot fall back to tokens", () => {
		expect(() => assertNoAuthTokens({})).not.toThrow();
		expect(() => assertNoAuthTokens({ NODE_AUTH_TOKEN: "" })).not.toThrow();
		expect(() => assertNoAuthTokens({ NODE_AUTH_TOKEN: "npm_secret" })).toThrow(/NODE_AUTH_TOKEN/);
		expect(() => assertNoAuthTokens({ NPM_TOKEN: "npm_secret" })).toThrow(/NPM_TOKEN/);
		expect(() => assertNoAuthTokens({ npm_config__authToken: "npm_secret" })).toThrow(
			/npm_config__authToken/,
		);
	});

	test("enforces Node >= 22.14.0 and npm >= 11.5.1 and normalizes repository URLs", () => {
		expect(() => assertMinimumVersions("24.0.0", "11.17.0")).not.toThrow();
		expect(() => assertMinimumVersions("22.14.0", "11.5.1")).not.toThrow();
		expect(() => assertMinimumVersions("22.13.9", "11.17.0")).toThrow(/Node/);
		expect(() => assertMinimumVersions("24.0.0", "10.9.9")).toThrow(/npm/);
		expect(() => parseSemver("not-a-version")).toThrow(/unparseable semver/);
		expect(normalizeRepositoryUrl(undefined)).toBe("");
		expect(normalizeRepositoryUrl("git+https://github.com/rolebook-authz/rolebook.git/")).toBe(
			EXPECTED_REPOSITORY_URL,
		);
	});

	test("parses CLI arguments and rejects missing or unknown flags", () => {
		expect(parseCliArgs(["--release-dir", "release-prep", "--expected-sha", COMMIT])).toEqual({
			releaseDir: "release-prep",
			expectedSha: COMMIT,
			dryRun: true,
		});
		expect(
			parseCliArgs(["--release-dir", "out", "--expected-sha", COMMIT, "--publish", "--dry-run"]),
		).toEqual({
			releaseDir: "out",
			expectedSha: COMMIT,
			dryRun: true,
		});
		expect(parseCliArgs(["--release-dir", "out", "--expected-sha", COMMIT, "--publish"])).toEqual({
			releaseDir: "out",
			expectedSha: COMMIT,
			dryRun: false,
		});
		expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown argument/);
		expect(() => parseCliArgs(["--release-dir", "out"])).toThrow(/Usage:/);
	});

	test("verifies release-plan.json, patch digest, tarball digests, and packed manifests", () => {
		const { dir } = makeFixtureRelease([
			{ name: "@rolebook/core", version: "1.0.0" },
			{ name: "@rolebook/sharing", version: "1.0.0" },
		]);
		try {
			const verified = verifyReleaseArtifacts(dir, COMMIT);
			expect(verified.map((item) => `${item.name}@${item.version}`)).toEqual([
				"@rolebook/core@1.0.0",
				"@rolebook/sharing@1.0.0",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("fails closed on invalid plan structure, digests, paths, and packed manifest fields", () => {
		const fixtures: string[] = [];
		const track = (fixture: { readonly dir: string }) => {
			fixtures.push(fixture.dir);
			return fixture.dir;
		};
		try {
			const base = [{ name: "@rolebook/core", version: "1.0.0" }] as const;
			expect(() => verifyReleaseArtifacts(track(makeFixtureRelease(base)), "bad-sha")).toThrow(
				/40-char git SHA/,
			);
			expect(() =>
				verifyReleaseArtifacts(track(makeFixtureRelease(base, { omitPlan: true })), COMMIT),
			).toThrow(/missing .*release-plan\.json/);
			expect(() =>
				verifyReleaseArtifacts(track(makeFixtureRelease(base, { omitPatch: true })), COMMIT),
			).toThrow(/missing .*release\.patch/);
			expect(() =>
				verifyReleaseArtifacts(
					track(makeFixtureRelease(base, { planOverrides: { schemaVersion: 2 } })),
					COMMIT,
				),
			).toThrow(/unsupported schemaVersion/);
			expect(() =>
				verifyReleaseArtifacts(
					track(makeFixtureRelease(base, { sourceCommit: "a".repeat(40) })),
					COMMIT,
				),
			).toThrow(/sourceCommit/);
			expect(() =>
				verifyReleaseArtifacts(track(makeFixtureRelease(base, { tamperPatch: true })), COMMIT),
			).toThrow(/release\.patch/);
			expect(() =>
				verifyReleaseArtifacts(
					track(makeFixtureRelease(base, { planOverrides: { releases: [] } })),
					COMMIT,
				),
			).toThrow(/no releases/);
			expect(() =>
				verifyReleaseArtifacts(
					track(makeFixtureRelease(base, { planOverrides: { artifacts: [] } })),
					COMMIT,
				),
			).toThrow(/artifact count/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease(base, {
							planOverrides: {
								releases: [
									{
										name: "@rolebook/core",
										directory: ".",
										type: "none",
										oldVersion: "1.0.0",
										newVersion: "1.0.0",
									},
									{
										name: "@rolebook/core",
										directory: ".",
										type: "none",
										oldVersion: "1.0.0",
										newVersion: "1.0.0",
									},
								],
								artifacts: [
									{ name: "@rolebook/core", sha256: "0", file: "tarballs/a.tgz" },
									{ name: "@rolebook/core", sha256: "0", file: "tarballs/b.tgz" },
								],
							},
						}),
					),
					COMMIT,
				),
			).toThrow(/duplicate release/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease(base, {
							planOverrides: {
								artifacts: [{ name: "unscoped", sha256: "0", file: "tarballs/a.tgz" }],
							},
						}),
					),
					COMMIT,
				),
			).toThrow(/unexpected package name/);
			const dup = makeFixtureRelease([
				{ name: "@rolebook/core", version: "1.0.0" },
				{ name: "@rolebook/sharing", version: "1.0.0" },
			]);
			fixtures.push(dup.dir);
			const dupPlan = JSON.parse(readFileSync(join(dup.dir, "release-plan.json"), "utf8")) as {
				artifacts: unknown[];
			};
			dupPlan.artifacts = [dupPlan.artifacts[0], dupPlan.artifacts[0]];
			writeFileSync(join(dup.dir, "release-plan.json"), JSON.stringify(dupPlan));
			expect(() => verifyReleaseArtifacts(dup.dir, COMMIT)).toThrow(/duplicate artifact/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease(base, {
							planOverrides: {
								artifacts: [{ name: "@rolebook/other", sha256: "0", file: "tarballs/a.tgz" }],
							},
						}),
					),
					COMMIT,
				),
			).toThrow(/not in planned releases/);
			expect(() =>
				verifyReleaseArtifacts(
					track(makeFixtureRelease(base, { filePath: "/tmp/abs.tgz" })),
					COMMIT,
				),
			).toThrow(/must be relative/);
			expect(() =>
				verifyReleaseArtifacts(
					track(makeFixtureRelease(base, { filePath: "../release-plan.json" })),
					COMMIT,
				),
			).toThrow(/escapes tarballs/);
			expect(() =>
				verifyReleaseArtifacts(track(makeFixtureRelease(base, { removeTarball: true })), COMMIT),
			).toThrow(/missing tarball/);
			expect(() =>
				verifyReleaseArtifacts(track(makeFixtureRelease(base, { tamperTarball: true })), COMMIT),
			).toThrow(/SHA-256/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease([
							{
								name: "@rolebook/core",
								version: "1.0.0",
								manifestOverrides: { name: "@rolebook/wrong" },
							},
						]),
					),
					COMMIT,
				),
			).toThrow(/packed manifest name/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease([
							{ name: "@rolebook/core", version: "1.0.0", manifestOverrides: { version: "2.0.0" } },
						]),
					),
					COMMIT,
				),
			).toThrow(/packed manifest version/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease([
							{ name: "@rolebook/core", version: "1.0.0", manifestOverrides: { private: true } },
						]),
					),
					COMMIT,
				),
			).toThrow(/marked private/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease([
							{
								name: "@rolebook/core",
								version: "1.0.0",
								manifestOverrides: { publishConfig: { access: "restricted", provenance: true } },
							},
						]),
					),
					COMMIT,
				),
			).toThrow(/publishConfig\.access/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease([
							{
								name: "@rolebook/core",
								version: "1.0.0",
								manifestOverrides: { publishConfig: { access: "public", provenance: false } },
							},
						]),
					),
					COMMIT,
				),
			).toThrow(/provenance/);
			expect(() =>
				verifyReleaseArtifacts(
					track(
						makeFixtureRelease([
							{
								name: "@rolebook/core",
								version: "1.0.0",
								manifestOverrides: {
									repository: { type: "git", url: "https://github.com/other/repo" },
								},
							},
						]),
					),
					COMMIT,
				),
			).toThrow(/repository\.url/);
		} finally {
			for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
		}
	});

	test("classifies present, 404/empty-version absent, and fails closed on bad/ambiguous responses", () => {
		expect(
			classifyRegistryIntegrityLookup(
				{ status: 0, stdout: '"sha512-abc=="\n', stderr: "" },
				"@rolebook/core@1.0.0",
			),
		).toEqual({ kind: "present", integrity: "sha512-abc==" });
		expect(
			classifyRegistryIntegrityLookup(
				{ status: 0, stdout: "", stderr: "" },
				"@rolebook/core@1.0.0",
			),
		).toEqual({ kind: "absent" });
		expect(
			classifyRegistryIntegrityLookup(
				{ status: 1, stdout: "", stderr: "npm error code E404" },
				"@rolebook/core@1.0.0",
			),
		).toEqual({ kind: "absent" });
		expect(() =>
			classifyRegistryIntegrityLookup(
				{ status: 0, stdout: "not-json", stderr: "" },
				"@rolebook/core@1.0.0",
			),
		).toThrow(/could not parse/);
		expect(() =>
			classifyRegistryIntegrityLookup(
				{ status: 0, stdout: '"md5-bad"', stderr: "" },
				"@rolebook/core@1.0.0",
			),
		).toThrow(/unexpected registry integrity/);
		expect(() =>
			classifyRegistryIntegrityLookup(
				{ status: 1, stdout: "", stderr: "npm error code E503" },
				"@rolebook/core@1.0.0",
			),
		).toThrow(/ambiguous registry lookup/);
	});

	test("only an explicit npm not-found code establishes registry absence", () => {
		const spec = "@rolebook/core@1.0.0";
		const summary = "Upstream returned 404 Not Found during metadata refresh";
		const classify = (code: string, stderr: string) =>
			classifyRegistryIntegrityLookup(
				{ status: 1, stdout: JSON.stringify({ error: { code, summary } }), stderr },
				spec,
			);
		expect(classify("E404", "")).toEqual({ kind: "absent" });
		expect(() => classify("E503", summary)).toThrow(/ambiguous registry lookup/);
		expect(() => classify("E404", "npm error code E503")).toThrow(/ambiguous registry lookup/);
		expect(() =>
			classifyRegistryIntegrityLookup({ status: 1, stdout: "", stderr: summary }, spec),
		).toThrow(/ambiguous registry lookup/);
	});

	test("CLI publication waits for the registry to serve its recipe packages", async () => {
		const workos = "@rolebook/sharing-workos";
		const cli = "@rolebook/cli";
		const { dir, integrities } = makeFixtureRelease(
			[workos, cli].map((name) => ({ name, version: "1.2.0" })),
		);
		try {
			const uploads: string[] = [];
			let visible = false;
			const publish = () =>
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					nodeVersion: "24.0.0",
					env: {},
					dryRun: false,
					wait: async () => {},
					log: () => {},
					runCommand: (_command, args) => {
						const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
						if (args[0] === "--version") return ok("11.17.0");
						if (args[0] === "publish") {
							uploads.push(args[1]?.includes("rolebook-cli-") ? cli : workos);
							return ok("");
						}
						if (args[0] !== "view") throw Error("unexpected command");
						if (args[2] === "dist-tags.latest") return ok('"1.2.0"');
						const spec = args[1] ?? "";
						if (!visible || !uploads.some((name) => spec === `${name}@1.2.0`))
							return { status: 1, stdout: "", stderr: "E404" };
						return ok(JSON.stringify(integrities.get(spec)));
					},
				});
			await expect(publish()).rejects.toThrow("verification timed out");
			expect(uploads).toEqual([workos]);
			visible = true;
			const resumed = await publish();
			expect(resumed.skipped).toEqual([`${workos}@1.2.0`]);
			expect(uploads).toEqual([workos, cli]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("runs dry-run, real publish with resume, and fails closed on runner/publish/verify errors", async () => {
		const { dir, integrities } = makeFixtureRelease([
			{ name: "@rolebook/core", version: "1.0.0" },
			{ name: "@rolebook/sharing", version: "1.0.0" },
		]);
		try {
			// Default runner error path (missing binary).
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: true,
					env: {},
					npmCommand: "rolebook-nonexistent-npm-binary",
				}),
			).rejects.toThrow(/failed to run/);

			// Default runner normal path (real process invocation via `node -e`).
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: true,
					env: {},
					npmCommand: "false",
				}),
			).rejects.toThrow(/could not read npm version/);

			// Dry-run path (uses --dry-run, no --provenance, no post-publish view).
			const dryCalls: string[][] = [];
			const dryOutcome = await publishRelease({
				releaseDir: dir,
				expectedSha: COMMIT,
				dryRun: true,
				env: {},
				nodeVersion: "24.0.0",
				runCommand: (_cmd, args) => {
					if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
					if (args[0] === "view") return { status: 1, stdout: "", stderr: "npm error code E404" };
					dryCalls.push([...args]);
					return { status: 0, stdout: "ok\n", stderr: "" };
				},
				log: () => {},
			});
			expect(dryOutcome).toEqual({
				published: ["@rolebook/core@1.0.0", "@rolebook/sharing@1.0.0"],
				skipped: [],
				dryRun: true,
			});
			expect(dryCalls[0]).toContain("--dry-run");
			expect(dryCalls[0]).not.toContain("--provenance");

			// Publish failure stops immediately.
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: false,
					env: {},
					nodeVersion: "24.0.0",
					runCommand: (_cmd, args) => {
						if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
						if (args[0] === "view") return { status: 1, stdout: "", stderr: "E404" };
						return { status: 1, stdout: "", stderr: "E403 forbidden" };
					},
					log: () => {},
				}),
			).rejects.toThrow(/npm-publish failed/);

			// Real publish with resume + post-publish verification.
			const publishedSet = new Set<string>(["@rolebook/core@1.0.0"]);
			const publishCalls: string[][] = [];
			const runner = (_cmd: string, args: readonly string[]): CommandResult => {
				if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
				if (args[0] === "view" && args[2] === "dist.integrity") {
					const spec = args[1] ?? "";
					if (publishedSet.has(spec)) {
						return { status: 0, stdout: JSON.stringify(integrities.get(spec)), stderr: "" };
					}
					return { status: 1, stdout: "", stderr: "npm error code E404" };
				}
				if (args[0] === "view" && args[2] === "dist-tags.latest") {
					return { status: 0, stdout: '"1.0.0"\n', stderr: "" };
				}
				if (args[0] === "publish") {
					publishCalls.push([...args]);
					publishedSet.add("@rolebook/sharing@1.0.0");
					return { status: 0, stdout: "+ @rolebook/sharing@1.0.0\n", stderr: "" };
				}
				throw new Error(`unexpected command: ${args.join(" ")}`);
			};
			const outcome = await publishRelease({
				releaseDir: dir,
				expectedSha: COMMIT,
				dryRun: false,
				env: {},
				nodeVersion: "24.0.0",
				runCommand: runner,
				log: () => {},
			});
			expect(outcome).toEqual({
				published: ["@rolebook/sharing@1.0.0"],
				skipped: ["@rolebook/core@1.0.0"],
				dryRun: false,
			});
			expect(publishCalls).toHaveLength(1);
			expect(publishCalls[0]).toContain("--provenance");
			expect(publishCalls[0]).toContain("--ignore-scripts");

			// Only the pending package is re-checked while its version and latest tag propagate.
			publishedSet.delete("@rolebook/sharing@1.0.0");
			publishCalls.length = 0;
			let versionChecks = 0;
			let tagChecks = 0;
			let coreChecks = 0;
			const waits: number[] = [];
			const recovered = await publishRelease({
				releaseDir: dir,
				expectedSha: COMMIT,
				dryRun: false,
				env: {},
				nodeVersion: "24.0.0",
				wait: async (ms) => {
					waits.push(ms);
				},
				log: () => {},
				runCommand: (cmd, args) => {
					if (args.includes("--prefer-online")) {
						if (args[1]?.startsWith("@rolebook/core")) coreChecks++;
						if (args[1] === "@rolebook/sharing@1.0.0" && ++versionChecks === 1)
							return { status: 1, stdout: "", stderr: "E404" };
						if (args[1] === "@rolebook/sharing") {
							tagChecks++;
							if (tagChecks === 1) return { status: 1, stdout: "", stderr: "E404" };
							if (tagChecks === 2) return { status: 0, stdout: "", stderr: "" };
							if (tagChecks === 3) return { status: 0, stdout: '"0.9.0"', stderr: "" };
						}
					}
					return runner(cmd, args);
				},
			});
			expect(recovered).toEqual(outcome);
			expect(publishCalls).toHaveLength(1);
			expect(waits).toEqual([5000, 10000, 20000, 40000]);
			expect(coreChecks).toBe(2);

			for (const [field, stdout, error] of [
				["dist.integrity", "", /timed out.*is not visible yet/],
				["dist-tags.latest", "{", /invalid JSON for dist-tags\.latest on @rolebook\/core/],
				["dist-tags.latest", "{}", /invalid dist-tags.latest/],
			] as const) {
				let slept = 0;
				await expect(
					publishRelease({
						releaseDir: dir,
						expectedSha: COMMIT,
						dryRun: false,
						env: {},
						nodeVersion: "24.0.0",
						log: () => {},
						wait: async () => {
							slept++;
						},
						runCommand: (cmd, args) =>
							args.includes("--prefer-online") && args[2] === field
								? { status: 0, stdout, stderr: "" }
								: runner(cmd, args),
					}),
				).rejects.toThrow(error);
				expect(slept).toBe(field === "dist.integrity" ? 10 : 0);
			}

			// Post-publish integrity mismatch fails verification.
			let publishCount = 0;
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: false,
					env: {},
					nodeVersion: "24.0.0",
					runCommand: (_cmd, args) => {
						if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
						if (args[0] === "view" && args[2] === "dist.integrity") {
							if (publishCount < 2) return { status: 1, stdout: "", stderr: "E404" };
							return { status: 0, stdout: '"sha512-WRONG=="\n', stderr: "" };
						}
						publishCount += 1;
						return { status: 0, stdout: "", stderr: "" };
					},
					log: () => {},
				}),
			).rejects.toThrow(/integrity mismatch after upload/);

			// Post-publish dist-tags.latest lookup failure fails verification.
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: false,
					env: {},
					nodeVersion: "24.0.0",
					runCommand: (_cmd, args) => {
						if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
						if (args[0] === "view" && args[2] === "dist.integrity") {
							return {
								status: 0,
								stdout: JSON.stringify(integrities.get(args[1] ?? "")),
								stderr: "",
							};
						}
						return { status: 1, stdout: "", stderr: "E500" };
					},
					log: () => {},
				}),
			).rejects.toThrow(/could not read dist-tags\.latest/);

			// A persistently stale latest tag exhausts the shared retry budget.
			const delays: number[] = [];
			const pendingLogs: string[] = [];
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: false,
					env: {},
					nodeVersion: "24.0.0",
					runCommand: (_cmd, args) => {
						if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
						if (args[0] === "view" && args[2] === "dist.integrity") {
							return {
								status: 0,
								stdout: JSON.stringify(integrities.get(args[1] ?? "")),
								stderr: "",
							};
						}
						return { status: 0, stdout: '"0.0.0-bootstrap.0"\n', stderr: "" };
					},
					wait: async (ms) => {
						delays.push(ms);
					},
					log: (line) => pendingLogs.push(line),
				}),
			).rejects.toThrow(/verification timed out/);
			expect(delays).toHaveLength(10);
			expect(pendingLogs.join("\n")).toContain("latest tag is 0.0.0-bootstrap.0");

			// Pre-existing mismatched integrity refuses to resume.
			await expect(
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: false,
					env: {},
					nodeVersion: "24.0.0",
					runCommand: (_cmd, args) => {
						if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
						return { status: 0, stdout: '"sha512-DIFFERENT=="\n', stderr: "" };
					},
					log: () => {},
				}),
			).rejects.toThrow(/different dist\.integrity/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("AI package publication", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	type Fixture = Parameters<typeof makeFixtureRelease>[0][number];
	const pkg = (
		name: string,
		version: string,
		peerDependencies: Record<string, string> = {},
		more: Record<string, unknown> = {},
	): Fixture => ({
		name: `@rolebook/${name}`,
		version,
		manifestOverrides: { peerDependencies, ...more },
	});
	const adapter = (name: string, version = "1.0.0", engine = "^1.0.0") =>
		pkg(name, version, { "@rolebook/ai": engine, ai: "^6.0.202 || ^7.0.82" });
	const core = pkg("core", "1.3.1");
	const guardrails = pkg("guardrails", "1.1.0", { "@rolebook/core": "^1.0.0" });
	const sharing = pkg("sharing", "2.1.1", { "@rolebook/core": "^1.0.0" });
	const engine = pkg("ai", "1.0.0", {
		"@rolebook/core": "^1.0.0",
		"@rolebook/guardrails": "^1.0.0",
		"@rolebook/sharing": "^2.1.0",
	});
	const [mcp, tanstack, vercel] = [
		adapter("mcp"),
		adapter("tanstack-ai"),
		adapter("vercel-ai-sdk"),
	] as const;
	const adapters = [mcp, tanstack, vercel];
	const cli = pkg("cli", "1.4.0");
	const full = [core, guardrails, sharing, engine, ...adapters, cli];

	/**
	 * A registry where an upload is visible only after `visibleAfter` milliseconds, on a clock that
	 * only waits and registry reads move. `latest` holds the versions that are released already. A
	 * read that needs more than its time limit is stopped, unless `overrun` lets it succeed late.
	 */
	function registry(
		packages: readonly Fixture[],
		options: {
			latest?: Record<string, string>;
			visibleAfter?: (name: string) => number;
			viewMs?: number;
			uploadMs?: number;
			overrun?: boolean;
		} = {},
	) {
		const { dir, integrities } = makeFixtureRelease(packages);
		dirs.push(dir);
		const clock = { ms: 0 };
		const latest = new Map(Object.entries(options.latest ?? {}));
		const uploaded = new Map<string, number>();
		const events: string[] = [];
		const answer: { change?: (args: readonly string[]) => CommandResult | undefined } = {};
		const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
		const absent = { status: 1, stdout: "", stderr: "npm error code E404" };
		const limits = { reads: [] as (number | undefined)[], uploads: [] as (number | undefined)[] };
		const runCommand = (
			_command: string,
			args: readonly string[],
			_env: NodeJS.ProcessEnv,
			timeoutMs?: number,
		): CommandResult => {
			limits[args[0] === "publish" ? "uploads" : "reads"].push(timeoutMs);
			if (args[0] === "--version") return ok("11.17.0");
			const changed = answer.change?.(args);
			if (changed) return changed;
			if (args[0] === "publish") {
				const found = packages.find(({ name, version }) =>
					args[1]?.endsWith(`/${name.slice(1).replace("/", "-")}-${version}.tgz`),
				);
				if (!found) throw new Error(`unexpected tarball ${args[1]}`);
				events.push(`publish ${found.name}`);
				clock.ms += options.uploadMs ?? 0;
				if (!args.includes("--dry-run")) uploaded.set(found.name, clock.ms);
				return ok("");
			}
			const viewMs = options.viewMs ?? 0;
			if (!options.overrun && timeoutMs !== undefined && viewMs > timeoutMs) {
				clock.ms += timeoutMs;
				throw new Error("npm-publish failed to run npm: spawnSync npm ETIMEDOUT");
			}
			clock.ms += viewMs;
			const [, spec = "", field] = args;
			const name = spec.replace(/(?!^)@.*$/, "");
			if (args.includes("--prefer-online")) events.push(`${field} ${name}`);
			const time = uploaded.get(name);
			const seen = time !== undefined && clock.ms >= time + (options.visibleAfter?.(name) ?? 0);
			const version = packages.find((entry) => entry.name === name)?.version;
			if (field === "dist.integrity")
				return seen ? ok(JSON.stringify(integrities.get(spec))) : absent;
			const tag = seen ? version : latest.get(name);
			return tag === undefined ? absent : ok(JSON.stringify(tag));
		};
		const waits: number[] = [];
		const logs: string[] = [];
		const publish = (dryRun = false) =>
			publishRelease({
				releaseDir: dir,
				expectedSha: COMMIT,
				dryRun,
				env: {},
				nodeVersion: "24.0.0",
				log: (line) => logs.push(line),
				now: () => clock.ms,
				wait: async (ms) => {
					waits.push(ms);
					clock.ms += ms;
				},
				runCommand,
			});
		const uploads = () =>
			events.filter((event) => event.startsWith("publish ")).map((event) => event.slice(8));
		return { publish, uploads, events, waits, logs, clock, answer, uploaded, limits };
	}
	const names = (packages: readonly Fixture[]) => packages.map(({ name }) => name);

	test("the engine waits for its guards, and each adapter for the engine", async () => {
		const host = registry(full, {
			visibleAfter: (name) => (/guardrails|\/ai$/.test(name) ? 12_000 : 0),
		});
		await host.publish();
		expect(host.uploads()).toEqual(names(full));
		const at = (event: string) => host.events.indexOf(event);
		for (const { name } of [core, guardrails, sharing])
			expect(at(`dist-tags.latest ${name}`)).toBeLessThan(at("publish @rolebook/ai"));
		expect(at("publish @rolebook/ai")).toBeLessThan(at("dist-tags.latest @rolebook/ai"));
		expect(at("dist-tags.latest @rolebook/ai")).toBeLessThan(at("publish @rolebook/mcp"));
		// One wait for guardrails and one for the engine. The other adapters and the CLI reuse them.
		expect(host.waits).toEqual([5_000, 10_000, 5_000, 10_000]);
		// The final check reads every package again.
		const last = host.events.slice(at("publish @rolebook/cli") + 1);
		for (const name of names(full)) expect(last).toContain(`dist.integrity ${name}`);
	});

	test("nothing that depends on an invisible or changed engine is uploaded", async () => {
		const beforeAdapters = names([core, guardrails, sharing, engine]);
		const hidden = registry(full, {
			visibleAfter: (name) => (name === "@rolebook/ai" ? Infinity : 0),
		});
		await expect(hidden.publish()).rejects.toThrow(
			/timed out after 11 checks: @rolebook\/ai@1\.0\.0 is not visible yet/,
		);
		expect(hidden.uploads()).toEqual(beforeAdapters);

		for (const [field, stdout, error] of [
			["dist.integrity", '"sha512-WRONG=="', /@rolebook\/ai@1\.0\.0 integrity mismatch/],
			[
				"dist-tags.latest",
				'"0.0.0-bootstrap.0"',
				/@rolebook\/ai latest tag is 0\.0\.0-bootstrap\.0/,
			],
		] as const) {
			const host = registry(full);
			host.answer.change = (args) =>
				args[2] === field && args.includes("--prefer-online") && args[1]?.startsWith("@rolebook/ai")
					? { status: 0, stdout, stderr: "" }
					: undefined;
			await expect(host.publish()).rejects.toThrow(error);
			expect(host.uploads()).toEqual(beforeAdapters);
		}

		const guard = registry(full, {
			visibleAfter: (name) => (name === "@rolebook/sharing" ? Infinity : 0),
		});
		await expect(guard.publish()).rejects.toThrow(/@rolebook\/sharing@2\.1\.1 is not visible yet/);
		expect(guard.uploads()).toEqual(names([core, guardrails, sharing]));
	});

	test("a resumed run checks the engine again before it uploads the next adapter", async () => {
		const host = registry(full);
		let failures = 1;
		host.answer.change = (args) =>
			args[0] === "publish" && args[1]?.includes("tanstack-ai") && failures-- > 0
				? { status: 1, stdout: "", stderr: "E500" }
				: undefined;
		await expect(host.publish()).rejects.toThrow(/npm-publish failed for @rolebook\/tanstack-ai/);
		expect(host.uploads()).toEqual(names([core, guardrails, sharing, engine, mcp]));

		// The uploads are on npm, but the engine's tag has moved in the meantime.
		host.events.length = 0;
		const unchanged = host.answer.change;
		host.answer.change = (args) =>
			args[1] === "@rolebook/ai" ? { status: 0, stdout: '"0.9.0"', stderr: "" } : undefined;
		await expect(host.publish()).rejects.toThrow(/latest tag is 0\.9\.0, expected 1\.0\.0/);
		expect(host.uploads()).toEqual([]);

		host.events.length = 0;
		host.answer.change = unchanged;
		const outcome = await host.publish();
		expect(outcome.skipped).toHaveLength(5);
		expect(host.uploads()).toEqual(names([tanstack, vercel, cli]));
		const before = host.events.slice(0, host.events.indexOf("publish @rolebook/tanstack-ai"));
		for (const name of names([core, guardrails, sharing, engine]))
			expect(before).toContain(`dist.integrity ${name}`);
	});

	test("a missing, misplaced or incompatible engine stops the run before any upload", async () => {
		const released = {
			"@rolebook/core": "1.3.0",
			"@rolebook/guardrails": "1.0.1",
			"@rolebook/sharing": "2.1.0",
		};
		const needs = (found: string) =>
			`needs @rolebook/ai ^1.0.0, but the release has none and npm has ${found}`;
		const stub = { ...released, "@rolebook/ai": "0.0.0-bootstrap.0" };
		for (const [packages, latest, error] of [
			[[core, adapter("mcp")], released, needs("no release")],
			[[core, adapter("mcp")], stub, needs("0.0.0-bootstrap.0")],
			[[core, adapter("mcp")], { ...released, "@rolebook/ai": "1.0.0-rc.1" }, needs("1.0.0-rc.1")],
			[[core, adapter("mcp")], { ...released, "@rolebook/ai": "2.0.0" }, needs("2.0.0")],
			[
				[core, adapter("mcp", "1.1.0", "^1.2.0")],
				{ ...released, "@rolebook/ai": "1.1.9" },
				"needs @rolebook/ai ^1.2.0",
			],
			[[core, mcp, engine], released, "@rolebook/mcp is ordered before @rolebook/ai"],
			[
				[core, engine, sharing, guardrails],
				released,
				"@rolebook/ai is ordered before @rolebook/sharing",
			],
			// Through the engine, an adapter also needs what the engine needs.
			[[engine, mcp, core], released, "@rolebook/ai is ordered before @rolebook/core"],
			[
				[core, engine],
				{ ...released, "@rolebook/sharing": "2.0.3" },
				"@rolebook/ai needs @rolebook/sharing ^2.1.0",
			],
			[[core, pkg("mcp", "1.0.0")], stub, "@rolebook/mcp does not require @rolebook/ai"],
			[
				[engine, pkg("mcp", "1.0.0", { "@rolebook/ai": "workspace:*" })],
				released,
				'unsupported range "workspace:*"',
			],
		] as const)
			for (const dryRun of [true, false]) {
				const host = registry(packages, { latest });
				await expect(host.publish(dryRun)).rejects.toThrow(error);
				expect(host.uploads()).toEqual([]);
			}

		// An unreadable registry is not a missing engine.
		const host = registry([core, adapter("mcp")]);
		host.answer.change = (args) =>
			args[1] === "@rolebook/ai" ? { status: 1, stdout: "", stderr: "E503" } : undefined;
		await expect(host.publish()).rejects.toThrow(/could not read dist-tags\.latest/);
		expect(host.uploads()).toEqual([]);
	});

	test("an incompatible engine in the same release is not reported as missing on npm", async () => {
		const host = registry([core, guardrails, sharing, engine, adapter("mcp", "1.1.0", "^1.2.0")], {
			latest: { "@rolebook/ai": "1.4.0" },
		});
		await expect(host.publish()).rejects.toThrow(
			"@rolebook/mcp needs @rolebook/ai ^1.2.0, but this release has 1.0.0",
		);
		expect(host.uploads()).toEqual([]);
	});

	test("a later release of one adapter uses the engine that is on npm", async () => {
		const host = registry([adapter("mcp", "1.0.1")], { latest: { "@rolebook/ai": "1.4.2" } });
		expect((await host.publish()).published).toEqual(["@rolebook/mcp@1.0.1"]);
		expect(host.waits).toEqual([]);
	});

	test("a dry run checks the order and uploads nothing", async () => {
		const host = registry(full);
		expect((await host.publish(true)).published).toHaveLength(full.length);
		expect(host.uploaded.size).toBe(0);
		expect(host.waits).toEqual([]);
		// The release holds everything the AI packages need, so npm is not asked.
		expect(host.events.filter((event) => !event.startsWith("publish"))).toEqual([]);
	});

	test("all the waits of one run together stay well inside the publish job's timeout", async () => {
		const workflow = readFileSync(
			join(import.meta.dir, "../.github/workflows/npm-publish.yml"),
			"utf8",
		);
		const job = workflow.slice(workflow.indexOf("\n  publish:"));
		const timeout = Number(/^ {4}timeout-minutes: (\d+)$/m.exec(job)?.[1]) * 60_000;
		// Uploads keep half of the job. Even after both budgets, minutes remain for setup and uploads.
		expect(VERIFICATION_BUDGET_MS).toBeLessThanOrEqual(timeout / 2);
		expect(VERIFICATION_BUDGET_MS + FINAL_VERIFICATION_RESERVE_MS).toBeLessThanOrEqual(
			timeout - 7 * 60_000,
		);

		// Every check needs almost its whole schedule: the engine's, the adapters', then the CLI's.
		const slow = registry(full, { visibleAfter: () => 430_000, viewMs: 100 });
		await expect(slow.publish()).rejects.toThrow(/verification timed out after \d+ checks/);
		expect(slow.uploads()).toEqual(names([core, guardrails, sharing, engine, ...adapters]));
		expect(slow.waits.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(
			VERIFICATION_BUDGET_MS,
		);
		expect(slow.clock.ms).toBeLessThan(VERIFICATION_BUDGET_MS + 60_000);
		// What was uploaded is visible by the next run, which has its own budget.
		slow.clock.ms += 430_000;
		await expect(slow.publish()).resolves.toMatchObject({
			published: ["@rolebook/cli@1.4.0"],
		});
	});

	test("slow reads use the same budget, and nothing is uploaded once it is used up", async () => {
		// A minute for every read would add up to more than an hour for the whole release.
		for (const overrun of [false, true]) {
			const slow = registry(full, { viewMs: 60_000, overrun });
			for (let run = 0; run < 2; run++) {
				const started = slow.clock.ms;
				slow.limits.reads.length = 0;
				await expect(slow.publish()).rejects.toThrow(/verification timed out/);
				expect(slow.clock.ms - started).toBeLessThanOrEqual(VERIFICATION_BUDGET_MS);
				// Each read may take only what the reads and waits before it have left.
				for (const [index, limit] of slow.limits.reads.entries())
					if (index > 0) expect(limit).toBe(VERIFICATION_BUDGET_MS - (index - 1) * 60_000);
				// The resumed run spends its own budget on reads of what is on npm already.
				expect(slow.uploads()).toEqual(names([core, guardrails, sharing, engine, mcp, tanstack]));
			}
			expect(slow.limits.uploads.every((limit) => limit === undefined)).toBe(true);
		}

		const control = registry(full, { viewMs: 1, uploadMs: 10 * 60_000 });
		expect((await control.publish()).published).toHaveLength(full.length);
		// The uploads took much longer than the budget. They neither count nor have a limit.
		expect(control.limits.uploads).toEqual(full.map(() => undefined));
		// Only the final check, which reads two fields of each package, may use the reserve.
		const final = control.limits.reads.length - 2 * full.length;
		for (const [index, limit] of control.limits.reads.entries()) {
			const budget = VERIFICATION_BUDGET_MS + (index < final ? 0 : FINAL_VERIFICATION_RESERVE_MS);
			expect(limit).toBeGreaterThan(budget - 1_000);
			expect(limit).toBeLessThanOrEqual(budget);
		}
	});

	test("a read that ends after the budget does not count, also when it succeeds", async () => {
		for (const viewMs of [VERIFICATION_BUDGET_MS, VERIFICATION_BUDGET_MS + 1])
			for (const dryRun of [true, false]) {
				const host = registry([core], { viewMs, overrun: true });
				await expect(host.publish(dryRun)).rejects.toThrow(/verification timed out/);
				expect(host.uploads()).toEqual([]);
			}
	});

	test("the reads before the first upload share the budget too", async () => {
		const latest = {
			"@rolebook/core": "1.3.0",
			"@rolebook/guardrails": "1.0.1",
			"@rolebook/sharing": "2.1.0",
		};
		const host = registry([engine, mcp], { latest, viewMs: 299_999 });
		await expect(host.publish()).rejects.toThrow(/verification timed out/);
		expect(host.limits.reads.slice(1)).toEqual([900_000, 600_001, 300_002, 3]);
		expect(host.uploads()).toEqual([]);
	});

	test("a resumed run that only skips still stops when its reads take too long", async () => {
		const host = registry(full);
		await host.publish();
		host.events.length = 0;
		const slow = host.clock.ms;
		host.answer.change = (args) => {
			if (args[0] === "view") host.clock.ms += 60_000;
			return undefined;
		};
		await expect(host.publish()).rejects.toThrow(/verification timed out/);
		expect(host.uploads()).toEqual([]);
		expect(host.clock.ms - slow).toBeLessThanOrEqual(
			VERIFICATION_BUDGET_MS + FINAL_VERIFICATION_RESERVE_MS,
		);
	});

	/**
	 * The checks before the engine, the adapters and the CLI wait 315, 255 and 315 seconds, which
	 * leaves 15 seconds of their budget. The CLI itself becomes visible `cliAfter` its upload.
	 */
	const nearlyExhausted = (cliAfter: number) =>
		registry(full, {
			visibleAfter: (name) => {
				if (name === cli.name) return cliAfter;
				return name === engine.name ? 250_000 : 310_000;
			},
		});

	test("the final check has its own time after the earlier checks used almost all of theirs", async () => {
		const host = nearlyExhausted(120_000);
		await expect(host.publish()).resolves.toMatchObject({ skipped: [] });
		expect(host.uploads()).toEqual(names(full));
		const beforeCli = host.waits.slice(0, -5);
		expect(beforeCli.reduce((total, ms) => total + ms, 0)).toBe(VERIFICATION_BUDGET_MS - 15_000);
		expect(host.waits.slice(-5)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000]);
	});

	test("an exhausted final check fails within its limit, and a rerun only checks again", async () => {
		const host = nearlyExhausted(500_000);
		await expect(host.publish()).rejects.toThrow(
			/timed out after 11 checks: @rolebook\/cli@1\.4\.0 is not visible yet \(after the last upload, 7m 15s spent, 1m 0s left\)/,
		);
		expect(host.uploads()).toEqual(names(full));
		expect(host.clock.ms).toBeLessThanOrEqual(
			VERIFICATION_BUDGET_MS + FINAL_VERIFICATION_RESERVE_MS,
		);
		expect(host.logs).toContain(
			"Registry check before @rolebook/cli@1.4.0: 3 packages, 5m 30s available.",
		);
		expect(host.logs).toContain(
			"Registry check before @rolebook/cli@1.4.0 passed after 9 checks in 5m 15s.",
		);
		expect(host.logs).toContain(
			"Registry check after the last upload: 8 packages, 8m 15s available.",
		);
		expect(host.logs).toContain(
			"Pending registry verification (after the last upload, check 2, 8m 10s left): @rolebook/cli@1.4.0 is not visible yet",
		);

		host.clock.ms += 120_000;
		host.events.length = 0;
		await expect(host.publish()).resolves.toMatchObject({
			published: [],
			skipped: full.map(({ name, version }) => `${name}@${version}`),
		});
		expect(host.uploads()).toEqual([]);
	});

	test("slow reads cannot extend the final check, which still fails closed", async () => {
		const host = nearlyExhausted(0);
		host.answer.change = (args) => {
			if (host.uploaded.has(cli.name) && args[0] === "view") host.clock.ms += 60_000;
			return undefined;
		};
		await expect(host.publish()).rejects.toThrow(
			/verification timed out: .* including the final check, used up 23m 0s/,
		);
		expect(host.uploads()).toEqual(names(full));
		expect(host.clock.ms).toBeLessThanOrEqual(
			VERIFICATION_BUDGET_MS + FINAL_VERIFICATION_RESERVE_MS + 60_000,
		);
	});

	test("the real runner stops a read that ignores SIGTERM, and fails", () => {
		const node = (script: string, timeoutMs?: number) =>
			runNpmCommand("node", ["-e", script], process.env, timeoutMs);
		const started = performance.now();
		expect(() =>
			node("process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 20_000)", 1_000),
		).toThrow(/failed to run node: .*ETIMEDOUT/);
		expect(performance.now() - started).toBeLessThan(10_000);
		for (const timeoutMs of [undefined, 20_000])
			expect(node("console.log('ok'); process.exit(3)", timeoutMs)).toEqual({
				status: 3,
				stdout: "ok\n",
				stderr: "",
			});
	});

	test("understands only caret ranges", () => {
		for (const [version, range, expected] of [
			["1.0.0", "^1.0.0", true],
			["1.9.0", "^1.2.3", true],
			["1.2.2", "^1.2.3", false],
			["2.0.0", "^1.0.0", false],
			["2.1.0", "^1.0.0 || ^2.1.0", true],
			["1.1.0-rc.1", "^1.0.0", false],
			["0.0.0-bootstrap.0", "^1.0.0", false],
		] as const)
			expect(satisfiesCaret(version, range)).toBe(expected);
		for (const range of ["", "*", "1.0.0", ">=1.0.0", "^0.1.0", "workspace:^", "^1.0.0 ^2.0.0"])
			expect(() => satisfiesCaret("1.0.0", range)).toThrow(/unsupported range/);
	});

	test("the packed AI manifests declare what the publisher checks", () => {
		const manifest = (name: string) =>
			JSON.parse(readFileSync(join(import.meta.dir, `../packages/${name}/package.json`), "utf8"));
		const { peerDependencies } = manifest("ai");
		expect(Object.keys(peerDependencies)).toEqual(names([core, guardrails, sharing]));
		const ranges = Object.values(peerDependencies);
		for (const { name } of adapters) {
			const range = manifest(name.slice("@rolebook/".length)).peerDependencies["@rolebook/ai"];
			expect(satisfiesCaret(manifest("ai").version, range)).toBe(true);
			ranges.push(range);
		}
		for (const range of ranges) expect(() => satisfiesCaret("1.0.0", String(range))).not.toThrow();
	});
});
