/**
 * Runs the pinned actionlint release. The archive is hashed before extraction, and the cache key
 * is that digest, so a partial download is replaced instead of executed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { join } from "node:path";
import { Glob } from "bun";

type ArchivePin = { readonly file: string; readonly sha256: string };
type ActionlintPin = {
	readonly version: string;
	readonly tag: string;
	readonly repository: string;
	readonly archives: Readonly<Record<string, ArchivePin>>;
};

const pinPath = join(import.meta.dir, "../ci/actionlint.json");

export function loadActionlintPin(path = pinPath): ActionlintPin {
	return JSON.parse(readFileSync(path, "utf8")) as ActionlintPin;
}

export function actionlintPlatform(os = platform(), cpu = arch()): string {
	let osName = "";
	if (os === "linux") osName = "linux";
	else if (os === "darwin") osName = "darwin";
	let cpuName = "";
	if (cpu === "x64") cpuName = "amd64";
	else if (cpu === "arm64") cpuName = "arm64";
	if (osName === "" || cpuName === "") {
		throw new Error(
			`actionlint has no pinned archive for ${os}/${cpu}. Supported platforms are linux and darwin on amd64 and arm64.`,
		);
	}
	return `${osName}-${cpuName}`;
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function archiveFor(pin: ActionlintPin, platformId: string): ArchivePin {
	const archive = pin.archives[platformId];
	if (!archive) {
		throw new Error(
			`actionlint ${pin.version} has no archive for ${platformId}. Refusing to download an unpinned build.`,
		);
	}
	return archive;
}

function cacheDirectory(cacheRoot: string, version: string, digest: string): string {
	return join(cacheRoot, `${version}-${digest}`);
}

/** Rejects before extraction. Callers must not spawn a binary after this throws. */
export function assertArchiveDigest(bytes: Uint8Array, expected: string, label: string): void {
	const actual = sha256Hex(bytes);
	if (actual !== expected) {
		throw new Error(
			`${label} checksum mismatch: expected ${expected}, got ${actual}. The archive was not extracted and actionlint was not run.`,
		);
	}
}

async function downloadArchive(pin: ActionlintPin, archive: ArchivePin): Promise<Uint8Array> {
	const url = `${pin.repository}/releases/download/${pin.tag}/${archive.file}`;
	let response: Response;
	try {
		response = await fetch(url);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(
			`Could not download ${url}: ${message}. Check the network and .github/ci/actionlint.json. actionlint was not run.`,
		);
	}
	if (!response.ok)
		throw new Error(`Could not download ${url}: HTTP ${response.status}. actionlint was not run.`);
	return new Uint8Array(await response.arrayBuffer());
}

export async function installActionlint(options?: {
	pin?: ActionlintPin;
	platformId?: string;
	archiveBytes?: Uint8Array;
	cacheRoot?: string;
}): Promise<{ binary: string; version: string; sha256: string }> {
	const pin = options?.pin ?? loadActionlintPin();
	const platformId = options?.platformId ?? actionlintPlatform();
	const archive = archiveFor(pin, platformId);
	const root = options?.cacheRoot ?? join(homedir(), ".cache", "rolebook", "actionlint");
	const directory = cacheDirectory(root, pin.version, archive.sha256);
	const binary = join(directory, "actionlint");
	const archivePath = join(directory, archive.file);
	let bytes = options?.archiveBytes;
	if (!bytes && (await Bun.file(archivePath).exists())) {
		const cached = new Uint8Array(readFileSync(archivePath));
		if (sha256Hex(cached) === archive.sha256) bytes = cached;
	}
	if (!bytes) bytes = await downloadArchive(pin, archive);
	assertArchiveDigest(bytes, archive.sha256, archive.file);
	rmSync(binary, { force: true });
	mkdirSync(directory, { recursive: true });
	await Bun.write(archivePath, bytes);
	const extracted = Bun.spawnSync(["tar", "-xzf", archivePath, "-C", directory], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (extracted.exitCode !== 0 || !(await Bun.file(binary).exists())) {
		rmSync(directory, { recursive: true, force: true });
		throw new Error(
			`Could not extract ${archive.file}: ${extracted.stderr.toString() || "actionlint binary missing"}.`,
		);
	}
	return { binary, version: pin.version, sha256: archive.sha256 };
}

export async function workflowFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	for await (const file of new Glob(".github/workflows/*.{yml,yaml}").scan({ cwd: root })) {
		files.push(file);
	}
	return files.sort();
}

export async function lintWorkflows(
	root: string,
	options?: { binary?: string; version?: string; sha256?: string },
): Promise<{ version: string; sha256: string }> {
	const installed = options?.binary
		? {
				binary: options.binary,
				version: options.version ?? "fixture",
				sha256: options.sha256 ?? "fixture",
			}
		: await installActionlint();
	const files = await workflowFiles(root);
	if (files.length === 0) throw new Error(`No GitHub Actions workflows under ${root}.`);
	const config = join(root, ".github/actionlint.yaml");
	const args = [installed.binary, "-shellcheck=", "-pyflakes="];
	if (existsSync(config)) args.push("-config-file", config);
	const result = Bun.spawnSync([...args, ...files], {
		cwd: root,
		stdout: "inherit",
		stderr: "inherit",
	});
	if (result.exitCode !== 0) {
		throw new Error(`actionlint ${installed.version} failed with exit code ${result.exitCode}.`);
	}
	console.log(
		`actionlint ${installed.version} (${installed.sha256}) checked ${files.length} workflow(s).`,
	);
	return { version: installed.version, sha256: installed.sha256 };
}
