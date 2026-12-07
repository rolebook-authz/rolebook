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
	},
): { readonly dir: string; readonly integrities: Map<string, string> } {
	const dir = mkdtempSync(join(tmpdir(), "rolebook-npm-publish-"));
	const tarballsDir = join(dir, "tarballs");
	mkdirSync(tarballsDir, { recursive: true });
	const patch = "diff --git a/x b/x\n";
	writeFileSync(join(dir, "release.patch"), patch);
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
	};
	writeFileSync(join(dir, "release-plan.json"), JSON.stringify(plan, null, "\t"));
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

	test("enforces Node >= 22.14.0 and npm >= 11.5.1 for OIDC trusted publishing", () => {
		expect(() => assertMinimumVersions("24.0.0", "11.17.0")).not.toThrow();
		expect(() => assertMinimumVersions("22.14.0", "11.5.1")).not.toThrow();
		expect(() => assertMinimumVersions("22.13.9", "11.17.0")).toThrow(/Node/);
		expect(() => assertMinimumVersions("24.0.0", "10.9.9")).toThrow(/npm/);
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

	test("fails closed on commit mismatch, tampered patch/tarball, traversal, or missing provenance", () => {
		const wrongCommit = makeFixtureRelease([{ name: "@rolebook/core", version: "1.0.0" }], {
			sourceCommit: "a".repeat(40),
		});
		const tamperedPatch = makeFixtureRelease([{ name: "@rolebook/core", version: "1.0.0" }], {
			tamperPatch: true,
		});
		const tamperedTarball = makeFixtureRelease([{ name: "@rolebook/core", version: "1.0.0" }], {
			tamperTarball: true,
		});
		const traversal = makeFixtureRelease([{ name: "@rolebook/core", version: "1.0.0" }], {
			filePath: "../release-plan.json",
		});
		const noProvenance = makeFixtureRelease([
			{
				name: "@rolebook/core",
				version: "1.0.0",
				manifestOverrides: { publishConfig: { access: "public", provenance: false } },
			},
		]);
		const wrongRepo = makeFixtureRelease([
			{
				name: "@rolebook/core",
				version: "1.0.0",
				manifestOverrides: { repository: { type: "git", url: "https://github.com/other/repo" } },
			},
		]);
		try {
			expect(() => verifyReleaseArtifacts(wrongCommit.dir, COMMIT)).toThrow(/sourceCommit/);
			expect(() => verifyReleaseArtifacts(tamperedPatch.dir, COMMIT)).toThrow(/release\.patch/);
			expect(() => verifyReleaseArtifacts(tamperedTarball.dir, COMMIT)).toThrow(/SHA-256/);
			expect(() => verifyReleaseArtifacts(traversal.dir, COMMIT)).toThrow(/escapes tarballs/);
			expect(() => verifyReleaseArtifacts(noProvenance.dir, COMMIT)).toThrow(/provenance/);
			expect(() => verifyReleaseArtifacts(wrongRepo.dir, COMMIT)).toThrow(/repository\.url/);
		} finally {
			for (const fixture of [
				wrongCommit,
				tamperedPatch,
				tamperedTarball,
				traversal,
				noProvenance,
				wrongRepo,
			]) {
				rmSync(fixture.dir, { recursive: true, force: true });
			}
		}
	});

	test("classifies present, 404/empty-version absent, and fails closed on ambiguous errors", () => {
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
				{ status: 1, stdout: "", stderr: "npm error code E503" },
				"@rolebook/core@1.0.0",
			),
		).toThrow(/ambiguous registry lookup/);
	});

	test("resumes cleanly: skips matching already-published packages, publishes missing ones with --provenance, and verifies post-publish", () => {
		const { dir, integrities } = makeFixtureRelease([
			{ name: "@rolebook/core", version: "1.0.0" },
			{ name: "@rolebook/sharing", version: "1.0.0" },
		]);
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
		try {
			const outcome = publishRelease({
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
			expect(publishCalls[0]).toContain("--access");
			expect(publishCalls[0]).toContain("public");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses to resume if an already-published version has a mismatched dist.integrity", () => {
		const { dir } = makeFixtureRelease([{ name: "@rolebook/core", version: "1.0.0" }]);
		const runner = (_cmd: string, args: readonly string[]): CommandResult => {
			if (args[0] === "--version") return { status: 0, stdout: "11.17.0\n", stderr: "" };
			if (args[0] === "view") {
				return { status: 0, stdout: '"sha512-DIFFERENT=="\n', stderr: "" };
			}
			throw new Error(`should not publish on mismatch: ${args.join(" ")}`);
		};
		try {
			expect(() =>
				publishRelease({
					releaseDir: dir,
					expectedSha: COMMIT,
					dryRun: false,
					env: {},
					nodeVersion: "24.0.0",
					runCommand: runner,
					log: () => {},
				}),
			).toThrow(/different dist\.integrity/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
