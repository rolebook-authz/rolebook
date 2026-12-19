import { describe, expect, test } from "bun:test";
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
	normalizeRepositoryUrl,
	parseCliArgs,
	parseSemver,
	publishRelease,
	sha256Hex,
	sriSha512,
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
