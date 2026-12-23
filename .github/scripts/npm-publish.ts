import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const EXPECTED_REPOSITORY = "rolebook-authz/rolebook";
export const EXPECTED_REPOSITORY_URL = `https://github.com/${EXPECTED_REPOSITORY}`;
export const NPM_REGISTRY_URL = "https://registry.npmjs.org";
export const MIN_NODE_VERSION = [22, 14, 0] as const;
export const MIN_NPM_VERSION = [11, 5, 1] as const;

export interface PlannedRelease {
	readonly name: string;
	readonly directory: string;
	readonly type: string;
	readonly oldVersion: string;
	readonly newVersion: string;
	readonly initial?: boolean;
	readonly changesetIds?: readonly string[];
}

export interface ReleaseArtifact {
	readonly name: string;
	readonly sha256: string;
	readonly file: string;
}

export interface ReleasePlan {
	readonly schemaVersion: number;
	readonly sourceCommit?: string;
	readonly patchSha256?: string;
	readonly releases: readonly PlannedRelease[];
	readonly artifacts?: readonly ReleaseArtifact[];
}

export interface PackedManifest {
	readonly name?: string;
	readonly version?: string;
	readonly private?: boolean;
	readonly publishConfig?: {
		readonly access?: string;
		readonly provenance?: boolean;
	};
	readonly repository?: {
		readonly url?: string;
	};
}

export interface VerifiedArtifact {
	readonly name: string;
	readonly version: string;
	readonly tarballPath: string;
	readonly sha256: string;
	readonly integrity: string;
}

export interface CommandResult {
	readonly status: number;
	readonly stdout: string;
	readonly stderr: string;
}

export type CommandRunner = (
	command: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
) => CommandResult;

export interface PublishOptions {
	readonly releaseDir: string;
	readonly expectedSha: string;
	readonly dryRun: boolean;
	readonly env?: NodeJS.ProcessEnv;
	readonly nodeVersion?: string;
	readonly npmCommand?: string;
	readonly runCommand?: CommandRunner;
	readonly log?: (line: string) => void;
	readonly wait?: (ms: number) => Promise<void>;
}

export interface PublishOutcome {
	readonly published: string[];
	readonly skipped: string[];
	readonly dryRun: boolean;
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;
const PACKAGE_NAME = /^@rolebook\/[a-z0-9][a-z0-9._-]*$/;

export function parseSemver(raw: string): readonly [number, number, number] {
	const cleaned = raw.trim().replace(/^v/, "");
	const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(cleaned);
	if (!match) throw new Error(`npm-publish refused: unparseable semver "${raw}"`);
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(
	actual: readonly [number, number, number],
	minimum: readonly [number, number, number],
): boolean {
	for (let index = 0; index < 3; index += 1) {
		const left = actual[index] ?? 0;
		const right = minimum[index] ?? 0;
		if (left !== right) return left > right;
	}
	return true;
}

export function assertMinimumVersions(nodeVersion: string, npmVersion: string): void {
	const parsedNode = parseSemver(nodeVersion);
	if (!versionAtLeast(parsedNode, MIN_NODE_VERSION)) {
		throw new Error(
			`npm-publish refused: Node ${nodeVersion} is older than ${MIN_NODE_VERSION.join(".")}`,
		);
	}
	const parsedNpm = parseSemver(npmVersion);
	if (!versionAtLeast(parsedNpm, MIN_NPM_VERSION)) {
		throw new Error(
			`npm-publish refused: npm ${npmVersion} is older than ${MIN_NPM_VERSION.join(".")} required for OIDC trusted publishing`,
		);
	}
}

export function assertNoAuthTokens(env: NodeJS.ProcessEnv): void {
	for (const key of ["NODE_AUTH_TOKEN", "NPM_TOKEN", "npm_config__authToken"]) {
		const value = env[key];
		if (value !== undefined && value.trim().length > 0) {
			throw new Error(
				`npm-publish refused: ${key} must be unset so publication uses tokenless OIDC only`,
			);
		}
	}
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function sriSha512(bytes: Uint8Array): string {
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function normalizeRepositoryUrl(url: string | undefined): string {
	if (!url) return "";
	return url
		.trim()
		.replace(/^git\+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
}

function defaultRunCommand(
	command: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): CommandResult {
	const result = spawnSync(command, [...args], {
		env,
		encoding: "utf8",
	});
	if (result.error) {
		throw new Error(`npm-publish failed to run ${command}: ${result.error.message}`);
	}
	return {
		status: result.status ?? 1,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function readPackedManifest(tarballPath: string): PackedManifest {
	const stdout = execFileSync("tar", ["-xOf", tarballPath, "package/package.json"], {
		encoding: "utf8",
	});
	return JSON.parse(stdout) as PackedManifest;
}

export function verifyReleaseArtifacts(
	releaseDir: string,
	expectedSha: string,
): VerifiedArtifact[] {
	if (!COMMIT_SHA.test(expectedSha)) {
		throw new Error(`npm-publish refused: expected_sha "${expectedSha}" is not a 40-char git SHA`);
	}
	const root = resolve(releaseDir);
	const planPath = join(root, "release-plan.json");
	const patchPath = join(root, "release.patch");
	if (!existsSync(planPath)) {
		throw new Error(`npm-publish refused: missing ${planPath}`);
	}
	if (!existsSync(patchPath)) {
		throw new Error(`npm-publish refused: missing ${patchPath}`);
	}
	const plan = JSON.parse(readFileSync(planPath, "utf8")) as ReleasePlan;
	if (plan.schemaVersion !== 1) {
		throw new Error(`npm-publish refused: unsupported schemaVersion ${String(plan.schemaVersion)}`);
	}
	if (plan.sourceCommit !== expectedSha) {
		throw new Error(
			`npm-publish refused: plan sourceCommit ${String(plan.sourceCommit)} does not match expected SHA ${expectedSha}`,
		);
	}
	const patchBytes = readFileSync(patchPath);
	const actualPatchSha = sha256Hex(patchBytes);
	if (plan.patchSha256 !== actualPatchSha) {
		throw new Error(
			`npm-publish refused: release.patch SHA-256 ${actualPatchSha} does not match plan ${String(plan.patchSha256)}`,
		);
	}
	if (!Array.isArray(plan.releases) || plan.releases.length === 0) {
		throw new Error("npm-publish refused: release plan has no releases");
	}
	if (!Array.isArray(plan.artifacts) || plan.artifacts.length !== plan.releases.length) {
		throw new Error("npm-publish refused: artifact count does not match planned releases");
	}
	const releaseByName = new Map<string, PlannedRelease>();
	for (const release of plan.releases) {
		if (releaseByName.has(release.name)) {
			throw new Error(`npm-publish refused: duplicate release entry for ${release.name}`);
		}
		releaseByName.set(release.name, release);
	}
	const tarballsRoot = resolve(root, "tarballs");
	const seenArtifacts = new Set<string>();
	const verified: VerifiedArtifact[] = [];
	for (const artifact of plan.artifacts) {
		if (!PACKAGE_NAME.test(artifact.name)) {
			throw new Error(`npm-publish refused: unexpected package name ${artifact.name}`);
		}
		if (seenArtifacts.has(artifact.name)) {
			throw new Error(`npm-publish refused: duplicate artifact entry for ${artifact.name}`);
		}
		seenArtifacts.add(artifact.name);
		const planned = releaseByName.get(artifact.name);
		if (!planned) {
			throw new Error(`npm-publish refused: artifact ${artifact.name} is not in planned releases`);
		}
		if (isAbsolute(artifact.file)) {
			throw new Error(`npm-publish refused: artifact path must be relative (${artifact.file})`);
		}
		const tarballPath = resolve(root, artifact.file);
		const relToTarballs = relative(tarballsRoot, tarballPath);
		if (
			relToTarballs.startsWith("..") ||
			isAbsolute(relToTarballs) ||
			!tarballPath.endsWith(".tgz")
		) {
			throw new Error(`npm-publish refused: artifact path escapes tarballs/ (${artifact.file})`);
		}
		if (!existsSync(tarballPath)) {
			throw new Error(`npm-publish refused: missing tarball ${artifact.file}`);
		}
		const bytes = readFileSync(tarballPath);
		const actualSha = sha256Hex(bytes);
		if (actualSha !== artifact.sha256) {
			throw new Error(
				`npm-publish refused: ${artifact.name} SHA-256 ${actualSha} does not match plan ${artifact.sha256}`,
			);
		}
		const manifest = readPackedManifest(tarballPath);
		if (manifest.name !== artifact.name) {
			throw new Error(
				`npm-publish refused: packed manifest name ${String(manifest.name)} != ${artifact.name}`,
			);
		}
		if (manifest.version !== planned.newVersion) {
			throw new Error(
				`npm-publish refused: packed manifest version ${String(manifest.version)} != ${planned.newVersion}`,
			);
		}
		if (manifest.private === true) {
			throw new Error(`npm-publish refused: ${artifact.name} is marked private`);
		}
		if (manifest.publishConfig?.access !== "public") {
			throw new Error(`npm-publish refused: ${artifact.name} publishConfig.access must be public`);
		}
		if (manifest.publishConfig?.provenance !== true) {
			throw new Error(
				`npm-publish refused: ${artifact.name} publishConfig.provenance must be true`,
			);
		}
		if (normalizeRepositoryUrl(manifest.repository?.url) !== EXPECTED_REPOSITORY_URL) {
			throw new Error(
				`npm-publish refused: ${artifact.name} repository.url ${String(manifest.repository?.url)} != ${EXPECTED_REPOSITORY_URL}`,
			);
		}
		verified.push({
			name: artifact.name,
			version: planned.newVersion,
			tarballPath,
			sha256: actualSha,
			integrity: sriSha512(bytes),
		});
	}
	return verified;
}

function registryNotFound(result: CommandResult): boolean {
	// npm view --json writes its error object to stdout. Registry messages can
	// mention a different HTTP status, so use only npm's reported error code.
	let code: unknown;
	try {
		code = JSON.parse(result.stdout)?.error?.code;
	} catch {
		// npm can also report the code only on stderr.
	}
	const stderr = result.stderr.trim();
	const codes = [...stderr.matchAll(/^npm (?:error|ERR!) code (\S+)\r?$/gm)];
	if (code !== undefined && code !== "E404") return false;
	if (codes.length > 0) return codes.every((match) => match[1] === "E404");
	return code === "E404" || stderr === "E404";
}

export function classifyRegistryIntegrityLookup(
	result: CommandResult,
	spec: string,
): { readonly kind: "present"; readonly integrity: string } | { readonly kind: "absent" } {
	if (result.status === 0) {
		const trimmed = result.stdout.trim();
		if (trimmed.length === 0) {
			// npm view exits 0 with empty stdout when the package exists (e.g. a bootstrap stub)
			// but the requested version does not exist yet.
			return { kind: "absent" };
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			throw new Error(`npm-publish refused: could not parse registry integrity for ${spec}`);
		}
		if (typeof parsed !== "string" || !parsed.startsWith("sha512-")) {
			throw new Error(
				`npm-publish refused: unexpected registry integrity payload for ${spec}: ${trimmed}`,
			);
		}
		return { kind: "present", integrity: parsed };
	}
	if (registryNotFound(result)) {
		return { kind: "absent" };
	}
	throw new Error(
		`npm-publish refused: ambiguous registry lookup for ${spec} (exit ${result.status}): ${result.stderr.trim() || result.stdout.trim()}`,
	);
}

// Shared across the whole release; a slow registry must not multiply the wait by the package count.
const verificationDelaysMs = [
	0, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000,
];

function pendingRegistryCheck(
	artifact: VerifiedArtifact,
	view: (spec: string, field: string) => CommandResult,
): string | undefined {
	const spec = `${artifact.name}@${artifact.version}`;
	const lookup = classifyRegistryIntegrityLookup(view(spec, "dist.integrity"), spec);
	if (lookup.kind === "absent") return `${spec} is not visible yet`;
	if (lookup.integrity !== artifact.integrity) {
		throw new Error(
			`npm-publish verification failed: ${spec} integrity mismatch after upload (registry=${lookup.integrity}, expected=${artifact.integrity})`,
		);
	}
	const result = view(artifact.name, "dist-tags.latest");
	if (result.status !== 0 && !registryNotFound(result)) {
		throw new Error(
			`npm-publish verification failed: could not read dist-tags.latest for ${artifact.name}: ${result.stderr.trim() || result.stdout.trim()}`,
		);
	}
	if (result.status !== 0 || !result.stdout.trim())
		return `${artifact.name} latest tag is not visible yet`;
	let latest: unknown;
	try {
		latest = JSON.parse(result.stdout);
	} catch {
		throw new Error(
			`npm-publish verification failed: invalid JSON for dist-tags.latest on ${artifact.name}`,
		);
	}
	if (typeof latest !== "string")
		throw new Error(
			`npm-publish verification failed: invalid dist-tags.latest for ${artifact.name}`,
		);
	if (latest !== artifact.version)
		return `${artifact.name} latest tag is ${latest}, expected ${artifact.version}`;
}

export async function publishRelease(options: PublishOptions): Promise<PublishOutcome> {
	const env = options.env ?? process.env;
	const npmCommand = options.npmCommand ?? "npm";
	const run = options.runCommand ?? defaultRunCommand;
	const log = options.log ?? console.log;
	const nodeVersion = options.nodeVersion ?? process.versions.node;

	assertNoAuthTokens(env);
	const npmVersionResult = run(npmCommand, ["--version"], env);
	if (npmVersionResult.status !== 0) {
		throw new Error(`npm-publish refused: could not read npm version: ${npmVersionResult.stderr}`);
	}
	assertMinimumVersions(nodeVersion, npmVersionResult.stdout.trim());

	const artifacts = verifyReleaseArtifacts(options.releaseDir, options.expectedSha);
	log(
		`Verified ${artifacts.length} tarballs against release-plan.json (${options.expectedSha}, dryRun=${String(options.dryRun)}).`,
	);

	const verifyVisible = async (batch: readonly VerifiedArtifact[]) => {
		const pending = new Set(batch);
		const wait = options.wait ?? delay;
		const view = (spec: string, field: string) =>
			run(
				npmCommand,
				["view", spec, field, "--json", "--prefer-online", "--registry", NPM_REGISTRY_URL],
				env,
			);
		let reasons: string[] = [];
		for (const ms of verificationDelaysMs) {
			if (ms > 0) await wait(ms);
			reasons = [];
			for (const artifact of pending) {
				const reason = pendingRegistryCheck(artifact, view);
				if (reason === undefined) pending.delete(artifact);
				else reasons.push(reason);
			}
			if (pending.size === 0) break;
			log(`Pending registry verification: ${reasons.join("; ")}`);
		}
		if (pending.size > 0)
			throw new Error(
				`npm-publish verification timed out after ${verificationDelaysMs.length} checks: ${reasons.join("; ")}`,
			);
	};

	const published: string[] = [];
	const skipped: string[] = [];

	for (const [index, artifact] of artifacts.entries()) {
		const spec = `${artifact.name}@${artifact.version}`;
		const lookup = classifyRegistryIntegrityLookup(
			run(
				npmCommand,
				["view", spec, "dist.integrity", "--json", "--registry", NPM_REGISTRY_URL],
				env,
			),
			spec,
		);
		if (lookup.kind === "present") {
			if (lookup.integrity !== artifact.integrity) {
				throw new Error(
					`npm-publish refused: ${spec} is already on npm with different dist.integrity (registry=${lookup.integrity}, local=${artifact.integrity})`,
				);
			}
			log(`SKIP ${spec} (already published with matching dist.integrity)`);
			skipped.push(spec);
			continue;
		}
		// A successful upload can precede registry visibility. Before exposing the
		// CLI, verify its co-released recipe packages, including those skipped on resume.
		if (!options.dryRun && artifact.name === "@rolebook/cli")
			await verifyVisible(artifacts.slice(0, index));
		const publishArgs = [
			"publish",
			artifact.tarballPath,
			"--registry",
			NPM_REGISTRY_URL,
			"--tag",
			"latest",
			"--access",
			"public",
			"--ignore-scripts",
			...(options.dryRun ? ["--dry-run"] : ["--provenance"]),
		];
		const publishResult = run(npmCommand, publishArgs, env);
		if (publishResult.status !== 0) {
			throw new Error(
				`npm-publish failed for ${spec} (exit ${publishResult.status}):\n${publishResult.stdout}\n${publishResult.stderr}`,
			);
		}
		log(`${options.dryRun ? "DRY-RUN OK" : "PUBLISHED"} ${spec}`);
		published.push(spec);
	}

	if (!options.dryRun) {
		await verifyVisible(artifacts);
		log(`Verified dist.integrity and dist-tags.latest for all ${artifacts.length} packages.`);
	}

	return { published, skipped, dryRun: options.dryRun };
}

export function parseCliArgs(argv: readonly string[]): {
	readonly releaseDir: string;
	readonly expectedSha: string;
	readonly dryRun: boolean;
} {
	let releaseDir = "";
	let expectedSha = "";
	let dryRun = true;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--release-dir") {
			releaseDir = argv[index + 1] ?? "";
			index += 1;
		} else if (arg === "--expected-sha") {
			expectedSha = argv[index + 1] ?? "";
			index += 1;
		} else if (arg === "--publish") {
			dryRun = false;
		} else if (arg === "--dry-run") {
			dryRun = true;
		} else {
			throw new Error(`Unknown argument: ${String(arg)}`);
		}
	}
	if (!releaseDir || !expectedSha) {
		throw new Error(
			"Usage: node .github/scripts/npm-publish-cli.ts --release-dir <dir> --expected-sha <40-char-sha> [--dry-run | --publish]",
		);
	}
	return { releaseDir, expectedSha, dryRun };
}
