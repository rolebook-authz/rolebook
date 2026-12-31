import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { resolve } from "node:path";
import { hashArtifact } from "./lib/artifact.js";
import { BuildFailure, REPO_ROOT, SKILLS_ROOT } from "./lib/manifest.js";

const EXPECTED_SKILLS_REPO = "rolebook-authz/rolebook-skills";

interface Receipt {
	readonly commit: string;
	readonly bundleVersion: string;
	readonly files: Readonly<Record<string, string>>;
}

function git(args: readonly string[], cwd: string = REPO_ROOT): string {
	return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

function isExpectedSkillsRemote(
	remoteUrl: string,
	expectedRepo: string = EXPECTED_SKILLS_REPO,
): boolean {
	const normalized = remoteUrl
		.trim()
		.replace(/\.git$/i, "")
		.replace(/\/+$/, "");
	return (
		normalized === `https://github.com/${expectedRepo}` ||
		normalized === `http://github.com/${expectedRepo}` ||
		normalized === `ssh://git@github.com/${expectedRepo}` ||
		normalized === `git@github.com:${expectedRepo}`
	);
}

/**
 * Verifies that a target clone is clean and points its `origin` remote at `rolebook-authz/rolebook-skills`
 * before `copyVerifiedBundle` replaces its contents.
 */
export function assertSafeSkillsClone(
	destination: string,
	expectedRepo: string = EXPECTED_SKILLS_REPO,
): void {
	const resolvedDest = resolve(destination);
	if (
		!existsSync(resolve(resolvedDest, ".git")) ||
		!statSync(resolve(resolvedDest, ".git")).isDirectory()
	) {
		throw new BuildFailure(resolvedDest, "clone has no .git directory");
	}
	if (
		existsSync(resolve(resolvedDest, "packages")) ||
		existsSync(resolve(resolvedDest, "skills", "src"))
	) {
		throw new BuildFailure(resolvedDest, "refusing to overwrite a Rolebook monorepo checkout");
	}
	let remoteUrl: string;
	try {
		remoteUrl = git(["remote", "get-url", "origin"], resolvedDest);
	} catch {
		throw new BuildFailure(resolvedDest, "clone has no origin remote");
	}
	if (!isExpectedSkillsRemote(remoteUrl, expectedRepo)) {
		throw new BuildFailure(
			resolvedDest,
			`clone origin remote (${remoteUrl}) does not match ${expectedRepo}`,
		);
	}
	const cloneStatus = git(
		[
			"status",
			"--porcelain=v1",
			"--ignored=matching",
			"--untracked-files=all",
			"--ignore-submodules=none",
		],
		resolvedDest,
	);
	if (cloneStatus !== "") {
		throw new BuildFailure(
			resolvedDest,
			"destination clone has uncommitted or untracked changes or ignored files",
		);
	}
	// Status can omit local edits to skip-worktree (S) or assume-unchanged (lowercase) files.
	const tracked = git(["ls-files", "-v", "-z"], resolvedDest);
	if (/(?:^|\0)[Sa-z] /.test(tracked)) {
		throw new BuildFailure(resolvedDest, "destination clone has index flags that can hide edits");
	}
}

/**
 * Checks a receipt, then replaces everything in the clone except `.git`.
 * Verification finishes before the destination is changed.
 */
export function copyVerifiedBundle(
	dist: string,
	destination: string,
	expected: Readonly<Record<string, string>>,
): void {
	const actual = hashArtifact(dist);
	const actualKeys = Object.keys(actual).sort();
	const expectedKeys = Object.keys(expected).sort();
	if (actualKeys.join("\0") !== expectedKeys.join("\0")) {
		throw new BuildFailure(dist, "dist files do not match the receipt");
	}
	for (const key of actualKeys) {
		if (actual[key] !== expected[key]) {
			throw new BuildFailure(resolve(dist, key), "hash does not match the receipt");
		}
	}
	const resolvedDest = resolve(destination);
	if (
		!existsSync(resolve(resolvedDest, ".git")) ||
		!statSync(resolve(resolvedDest, ".git")).isDirectory()
	) {
		throw new BuildFailure(resolvedDest, "clone has no .git directory");
	}
	if (
		realpathSync(resolvedDest) === realpathSync(REPO_ROOT) ||
		existsSync(resolve(resolvedDest, "packages")) ||
		existsSync(resolve(resolvedDest, "skills", "src"))
	) {
		throw new BuildFailure(resolvedDest, "refusing to overwrite a Rolebook monorepo checkout");
	}
	for (const entry of readdirSync(resolvedDest)) {
		if (entry === ".git") continue;
		rmSync(resolve(resolvedDest, entry), { recursive: true, force: true });
	}
	for (const entry of readdirSync(dist)) {
		cpSync(resolve(dist, entry), resolve(resolvedDest, entry), { recursive: true });
	}
}

/**
 * Copies a verified `.release/dist` into a local clone of `rolebook-authz/rolebook-skills`.
 * Runs no network command and creates no commits; a maintainer runs the printed commands after review.
 */
export function publish(clone: string): void {
	const status = git(["status", "--porcelain"]);
	if (status !== "") throw new BuildFailure(REPO_ROOT, "git tree is not clean");
	const head = git(["rev-parse", "HEAD"]);
	const receiptPath = resolve(SKILLS_ROOT, ".release/receipt.json");
	const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Receipt;
	if (receipt.commit !== head) {
		throw new BuildFailure(receiptPath, `receipt commit ${receipt.commit} is not HEAD ${head}`);
	}
	const resolvedClone = resolve(clone);
	assertSafeSkillsClone(resolvedClone);
	copyVerifiedBundle(resolve(SKILLS_ROOT, ".release/dist"), resolvedClone, receipt.files);
	const version = receipt.bundleVersion;
	console.log(`git add -A`);
	console.log(`git commit -m "release: v${version}"`);
	console.log(`git tag "v${version}"`);
}

if (import.meta.main) {
	const clone = process.argv[2];
	if (!clone) {
		console.error("usage: bun scripts/publish.ts <path to a local clone>");
		process.exit(1);
	}
	try {
		publish(clone);
	} catch (error) {
		if (error instanceof BuildFailure) {
			console.error(`${error.file}: ${error.reason}`);
			process.exit(1);
		}
		throw error;
	}
}
