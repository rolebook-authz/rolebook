/** Decides whether the Python, Go and Rust clients that were installed are the released ones. */
import { CheckError } from "./container/task";
import type { CommandResult } from "./contract";
import { assetNames, REPOSITORY } from "./github";

export const GO_MODULE = `github.com/${REPOSITORY}/sdks/go`;
export const RUST_GIT = `https://github.com/${REPOSITORY}.git`;
/** The Tokio that `sdks/rust/Cargo.lock` resolves. A test compares the two. */
export const TOKIO_VERSION = "1.54.1";
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";
const GO_SUM = /^h1:[A-Za-z0-9+/]{43}=$/;

/** The fields of a record from a container. Every value in it still has to be checked. */
type Untrusted<Fields extends string> = Partial<Record<Fields, unknown>>;

function parse<Fields extends string>(text: string): Untrusted<Fields> | undefined {
	try {
		return JSON.parse(text) ?? undefined;
	} catch {
		return undefined;
	}
}

export function checkPythonInstall(
	stdout: string,
	release: { version: string; wheelSha256: string },
	python: string,
): void {
	const found = parse<"python" | "distributions" | "module" | "origin" | "typed" | "contract">(
		stdout,
	);
	const origin = found?.origin as
		| { url?: unknown; archive_info?: { hashes?: { sha256?: unknown } } }
		| null
		| undefined;
	if (found?.python !== python) throw new CheckError("TOOL_VERSION_MISMATCH");
	if (
		JSON.stringify(found.distributions) !== JSON.stringify([`rolebook==${release.version}`]) ||
		typeof found.module !== "string" ||
		!/^\/consumer\/venv\/lib\/python[\d.]+\/site-packages\/rolebook\/__init__\.py$/.test(
			found.module,
		) ||
		origin?.url !== `file:///assets/${assetNames(release.version).wheel}` ||
		origin.archive_info?.hashes?.sha256 !== release.wheelSha256 ||
		found.typed !== true ||
		found.contract !== true
	)
		throw new CheckError("SDK_INSTALL_FAILED");
}

/** Requires the settings Go itself reports, so nothing in the image can change where it looks. */
export function checkGoSettings(
	stdout: string,
	version: string,
	expected: Readonly<Record<string, string>>,
): void {
	const found = parse<string>(stdout);
	if (found?.GOVERSION !== `go${version}`) throw new CheckError("TOOL_VERSION_MISMATCH");
	for (const [name, value] of Object.entries(expected))
		if (found[name] !== value) throw new CheckError("TOOL_SETTINGS_MISMATCH", name);
}

export type GoModule = { sum: string; goModSum: string };

/**
 * Requires the module that Go read from the repository itself, at the release commit. An answer that
 * contradicts the release fails. An answer that lacks evidence is inconclusive.
 */
export function checkGoModule(
	result: CommandResult,
	release: { version: string; commit: string },
): GoModule {
	const found = parse<"Path" | "Version" | "Error" | "Replace" | "Origin" | "Sum" | "GoModSum">(
		result.stdout,
	);
	if (result.timedOut) throw new CheckError("STAGE_TIMEOUT");
	const failed = result.status !== 0 || result.truncated || !found || found.Error;
	if (failed) {
		// Go reports a checksum failure in the record or, when it stops at once, on stderr.
		if (/checksum mismatch|SECURITY ERROR/.test(`${found?.Error} ${result.stderr}`))
			throw new CheckError("GO_CHECKSUM_MISMATCH");
	}
	if (!found || result.truncated) throw new CheckError("GO_MODULE_UNAVAILABLE");
	const version = `v${release.version}`;
	// Go can resolve the origin before a later step of the same download fails.
	const expected = {
		VCS: "git",
		URL: `https://github.com/${REPOSITORY}`,
		Subdir: "sdks/go",
		Ref: `refs/tags/sdks/go/${version}`,
		Hash: release.commit,
	};
	const fields = Object.entries(expected).map(([name, value]) => ({
		name,
		value,
		actual: (found.Origin as Untrusted<string> | undefined)?.[name] || undefined,
	}));
	const wrong = fields.find(({ value, actual }) => actual !== undefined && actual !== value);
	if (wrong) throw new CheckError("GO_ORIGIN_MISMATCH", wrong.name);
	if (failed) throw new CheckError("GO_MODULE_UNAVAILABLE");
	if (found.Path !== GO_MODULE || found.Version !== version || found.Replace !== undefined)
		throw new CheckError("GO_MODULE_MISMATCH");
	const missing = fields.find(({ actual }) => actual === undefined);
	if (missing) throw new CheckError("GO_ORIGIN_MISSING", missing.name);
	const [sum, goModSum] = [String(found.Sum), String(found.GoModSum)];
	if (!GO_SUM.test(sum) || !GO_SUM.test(goModSum)) throw new CheckError("GO_CHECKSUM_UNPROVEN");
	return { sum, goModSum };
}

/** Where Go keeps the record it verified with the checksum database, inside a fresh module cache. */
export function goLookupPath(version: string): string {
	return `cache/download/sumdb/sum.golang.org/lookup/${GO_MODULE}@v${version}`;
}

/** Requires the public checksum database to have the same checksums for the module and its go.mod. */
export function checkGoDatabase(
	lookup: string | undefined,
	version: string,
	{ sum, goModSum }: GoModule,
): void {
	for (const [name, expected] of [
		[`${GO_MODULE} v${version} `, sum],
		[`${GO_MODULE} v${version}/go.mod `, goModSum],
	] as const) {
		const lines = (lookup ?? "").split("\n").filter((line) => line.startsWith(name));
		if (lines.length === 0) throw new CheckError("GO_CHECKSUM_UNPROVEN");
		if (lines.some((line) => line !== name + expected))
			throw new CheckError("GO_CHECKSUM_MISMATCH");
	}
}

/** Requires the built program to contain the verified module, unreplaced, and no other. */
export function checkGoBuild(stdout: string, version: string, { sum }: GoModule): void {
	const dependencies = parse<"Deps">(stdout)?.Deps;
	const [module, ...others] = (Array.isArray(dependencies) ? dependencies : []) as Untrusted<
		"Path" | "Version" | "Sum" | "Replace"
	>[];
	if (
		module === undefined ||
		others.length > 0 ||
		module.Path !== GO_MODULE ||
		module.Version !== `v${version}` ||
		module.Sum !== sum ||
		module.Replace !== undefined
	)
		throw new CheckError("SDK_INSTALL_FAILED");
}

export const RUST_CONSUMER = "rolebook-published-rust";

export function cargoManifest(version: string): string {
	return `[package]
name = "${RUST_CONSUMER}"
version = "0.0.0"
edition = "2024"
rust-version = "1.96"
publish = false

[dependencies]
rolebook = { git = "${RUST_GIT}", tag = "sdks/rust/v${version}" }
tokio = { version = "=${TOKIO_VERSION}", features = ["macros", "rt", "time"] }

[profile.dev]
debug = false
incremental = false
`;
}

/**
 * Requires a lock with the released crate from the release commit, and everything else from
 * crates.io with a checksum. Returns the other packages, as a record of what was built.
 */
export function checkCargoLock(
	text: string | undefined,
	release: { version: string; commit: string },
): string[] {
	type Package = Untrusted<"name" | "version" | "source" | "checksum" | "dependencies">;
	let lock: { version?: unknown; package?: unknown };
	try {
		lock = Bun.TOML.parse(text ?? "") as typeof lock;
	} catch {
		throw new CheckError("RUST_LOCK_INVALID");
	}
	const packages = (Array.isArray(lock.package) ? lock.package : []) as Package[];
	const named = (name: string) => packages.filter((entry) => entry.name === name);
	const [consumer, sdk, tokio] = [RUST_CONSUMER, "rolebook", "tokio"].map((name) => {
		const [entry, ...others] = named(name);
		if (!entry || others.length > 0) throw new CheckError("RUST_LOCK_INVALID", name);
		return entry;
	}) as [Package, Package, Package];
	if (
		lock.version !== 4 ||
		consumer.source !== undefined ||
		JSON.stringify(consumer.dependencies) !== '["rolebook","tokio"]' ||
		tokio.version !== TOKIO_VERSION
	)
		throw new CheckError("RUST_LOCK_INVALID");
	const tag = encodeURIComponent(`sdks/rust/v${release.version}`);
	if (
		sdk.version !== release.version ||
		sdk.source !== `git+${RUST_GIT}?tag=${tag}#${release.commit}`
	)
		throw new CheckError("RUST_SOURCE_MISMATCH");
	return packages
		.filter((entry) => entry !== consumer && entry !== sdk)
		.map(({ name, version, source, checksum }) => {
			if (source !== CRATES_IO || !/^[0-9a-f]{64}$/.test(String(checksum)))
				throw new CheckError("RUST_LOCK_INVALID", String(name));
			return `${name}@${version} sha256:${checksum}`;
		});
}
