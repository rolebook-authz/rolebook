import { satisfies, valid } from "semver";
import { REGISTRY } from "./container/npm";
import type { ChildResult } from "./container/process";
import { SLSA_PROVENANCE, SOURCE_REPOSITORY } from "./container/provenance";
import { CheckError, type Target } from "./container/task";
import { packageName } from "./container/tree";

const CORE = "@rolebook/core";
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

export type Recorded = { name: string; version: string };
export type Inventory = { published: Recorded[]; excluded: { name: string; reason: string }[] };

export type Selection =
	| { ecosystem: "npm" }
	/** The same stable versions as `validate_identity` in `sdks/release/release.py`. */
	| { ecosystem: "sdks" | "all"; sdkVersion: string };

export function parseArguments(argv: readonly string[]): Selection {
	const args = argv[0] === "--" ? argv.slice(1) : argv;
	const options = new Map<string | undefined, string | undefined>();
	for (let index = 0; index < args.length; index += 2) options.set(args[index], args[index + 1]);
	const ecosystem = options.get("--only");
	const sdkVersion = options.get("--sdk-version");
	// A repeated option leaves fewer entries than arguments.
	if (args.length === options.size * 2) {
		if (ecosystem === "npm" && options.size === 1) return { ecosystem };
		if (
			(ecosystem === "sdks" || ecosystem === "all") &&
			options.size === 2 &&
			/^0\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(sdkVersion ?? "")
		)
			return { ecosystem, sdkVersion: sdkVersion ?? "" };
	}
	throw new CheckError("INVALID_USAGE");
}

function parse(text: string, reason: "INVENTORY_INVALID" | "PIN_INVALID"): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new CheckError(reason);
	}
}

/** Every package with a recorded release. A null release is excluded with its reason. */
export function parseInventory(text: string): Inventory {
	const inventory = parse(text, "INVENTORY_INVALID") as {
		registry?: unknown;
		repository?: unknown;
		packages?: { name?: unknown; latestPublished?: unknown }[];
	} | null;
	if (
		`${inventory?.registry}/` !== REGISTRY ||
		inventory?.repository !== SOURCE_REPOSITORY ||
		!Array.isArray(inventory.packages)
	)
		throw new CheckError("INVENTORY_INVALID");
	const published: Recorded[] = [];
	const excluded: Inventory["excluded"] = [];
	const names = new Set<string>();
	for (const entry of inventory.packages) {
		const name = entry?.name;
		if (
			typeof name !== "string" ||
			!/^@rolebook\/[a-z0-9][a-z0-9-]*$/.test(name) ||
			names.has(name)
		)
			throw new CheckError("INVENTORY_INVALID");
		names.add(name);
		const version = entry.latestPublished;
		if (version === null) excluded.push({ name, reason: "no recorded release" });
		else if (typeof version === "string" && valid(version) === version)
			published.push({ name, version });
		else throw new CheckError("INVENTORY_INVALID", name);
	}
	if (!published.some(({ name }) => name === CORE)) throw new CheckError("INVENTORY_INVALID");
	return { published, excluded };
}

/** The README's one Quick start example, unchanged. */
export function quickstartExample(readme: string): string {
	const sections = readme.split(/^(?=## )/m).filter((part) => /^## Quick start$/m.test(part));
	const examples = [...(sections[0] ?? "").matchAll(/^```ts\n([\s\S]*?)^```$/gm)];
	const code = examples[0]?.[1];
	if (
		sections.length !== 1 ||
		examples.length !== 1 ||
		!code ||
		!/^import \{[^}]+\} from "@rolebook\/core";$/m.test(code)
	)
		throw new CheckError("README_EXAMPLE_INVALID");
	return code;
}

/** The exact external versions that the repository's own consumer checks use. */
export function externalPins(runtimes: string, consumers: string): Map<string, string> {
	const pins = new Map<string, string>();
	const add = (entries: Record<string, unknown> | undefined) => {
		for (const [name, version] of Object.entries(entries ?? {})) {
			if (
				typeof version !== "string" ||
				valid(version) !== version ||
				(pins.get(name) ?? version) !== version
			)
				throw new CheckError("PIN_INVALID", name);
			pins.set(name, version);
		}
	};
	const matrix = parse(consumers, "PIN_INVALID") as { externalPeers?: Record<string, unknown> };
	add(matrix.externalPeers);
	const { externalDependencies } = parse(runtimes, "PIN_INVALID") as {
		externalDependencies?: Record<string, Record<string, unknown>>;
	};
	for (const entries of Object.values(externalDependencies ?? {})) add(entries);
	return pins;
}

/** The runtime value each published root is expected to export. */
export function rootExports(
	published: readonly Recorded[],
	consumers: string,
): { name: string; value: string }[] {
	const matrix = parse(consumers, "PIN_INVALID") as {
		exports?: Record<string, Record<string, { value?: unknown }>>;
	};
	return published.map(({ name }) => {
		const value = matrix.exports?.[name]?.["."]?.value;
		if (typeof value !== "string") throw new CheckError("ROOT_EXPORT_UNDECLARED", name);
		return { name, value };
	});
}

export function tarballUrl(name: string, version: string): string {
	return `${REGISTRY}${name}/-/${name.slice(name.indexOf("/") + 1)}-${version}.tgz`;
}

export type RegistryRecord = {
	name?: unknown;
	version?: unknown;
	repository?: { url?: unknown };
	peerDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
	dist?: {
		tarball?: unknown;
		integrity?: unknown;
		attestations?: { provenance?: { predicateType?: unknown } };
	};
};

/** Requires npm's `latest` to be the recorded release, published from this repository. */
export function checkRecord({ name, version }: Recorded, record: RegistryRecord | null): Target {
	const integrity = record?.dist?.integrity;
	if (
		record?.name !== name ||
		record.version !== version ||
		record.repository?.url !== `git+${SOURCE_REPOSITORY}.git` ||
		record.dist?.tarball !== tarballUrl(name, version) ||
		typeof integrity !== "string" ||
		!INTEGRITY.test(integrity) ||
		record.dist.attestations?.provenance?.predicateType !== SLSA_PROVENANCE
	)
		throw new CheckError("REGISTRY_RECORD_MISMATCH", name);
	return { name, version, integrity };
}

/** Exact dependencies of the consumer that installs every root, with all required peers. */
export function rootsDependencies(
	published: readonly Recorded[],
	records: ReadonlyMap<string, RegistryRecord>,
	runtimes: string,
	pins: ReadonlyMap<string, string>,
): Record<string, string> {
	const versions = new Map(published.map(({ name, version }) => [name, version]));
	const dependencies = Object.fromEntries(versions);
	const extra = (
		parse(runtimes, "PIN_INVALID") as {
			externalDependencies?: Record<string, Record<string, string>>;
		}
	).externalDependencies;
	for (const { name } of published) {
		const record = records.get(name);
		for (const [peer, range] of Object.entries(record?.peerDependencies ?? {})) {
			if (record?.peerDependenciesMeta?.[peer]?.optional) continue;
			const version = versions.get(peer) ?? pins.get(peer);
			if (!version || !satisfies(version, range)) throw new CheckError("PIN_INVALID", peer);
			dependencies[peer] = version;
		}
		Object.assign(dependencies, extra?.[name]);
	}
	return dependencies;
}

type LockPackages = Record<
	string,
	{
		name?: unknown;
		version?: unknown;
		resolved?: unknown;
		integrity?: unknown;
		link?: unknown;
		inBundle?: unknown;
		optional?: unknown;
		dependencies?: Record<string, string>;
	}
>;
type Lock = { lockfileVersion?: unknown; packages?: LockPackages };

/**
 * Requires a lock that installs only registry tarballs, each under its own name, and exactly the
 * verified Rolebook packages. Returns the packages without the consumer itself.
 */
export function checkLock(
	text: string,
	dependencies: Readonly<Record<string, string>>,
	targets: readonly Target[],
): LockPackages {
	let lock: Lock | null;
	try {
		lock = JSON.parse(text);
	} catch {
		throw new CheckError("LOCK_INVALID");
	}
	const { "": root, ...packages } = lock?.packages ?? {};
	const requested = Object.entries(root?.dependencies ?? {});
	if (
		lock?.lockfileVersion !== 3 ||
		requested.length !== Object.keys(dependencies).length ||
		requested.some(([name, version]) => dependencies[name] !== version)
	)
		throw new CheckError("LOCK_INVALID");
	const expected = new Map(targets.map((target) => [`node_modules/${target.name}`, target]));
	for (const [path, entry] of Object.entries(packages)) {
		const segments = path.split(/(?:^|\/)node_modules\//);
		const name = segments.at(-1) ?? "";
		if (
			segments[0] !== "" ||
			segments.includes("rolebook") ||
			!segments.slice(1).every((segment) => PACKAGE_NAME.test(segment)) ||
			entry.link !== undefined ||
			entry.inBundle !== undefined ||
			entry.name !== undefined ||
			typeof entry.version !== "string" ||
			valid(entry.version) !== entry.version ||
			entry.resolved !== tarballUrl(name, entry.version) ||
			typeof entry.integrity !== "string" ||
			!INTEGRITY.test(entry.integrity)
		)
			throw new CheckError("LOCK_INVALID", name);
		if (!name.startsWith("@rolebook/")) continue;
		const target = expected.get(path);
		if (!target) throw new CheckError("LOCK_INVALID", name);
		if (target.version !== entry.version || target.integrity !== entry.integrity)
			throw new CheckError("INTEGRITY_MISMATCH", name);
		expected.delete(path);
	}
	const [absent] = expected.values();
	if (absent) throw new CheckError("LOCK_INVALID", absent.name);
	for (const [name, version] of Object.entries(dependencies))
		if (packages[`node_modules/${name}`]?.version !== version)
			throw new CheckError("LOCK_INVALID", name);
	return packages;
}

/**
 * Requires every locked package, at every depth and for every platform, to have the integrity that
 * the registry signed for that name and version.
 */
export function checkSigned(packages: LockPackages, signed: unknown): void {
	const integrities = new Map<string, unknown>();
	for (const entry of Array.isArray(signed) ? (signed as (Target | null)[]) : []) {
		const spec = `${entry?.name}@${entry?.version}`;
		// Two answers for one package would leave open which of them was signed.
		if (integrities.has(spec)) throw new CheckError("SIGNATURE_CHECK_FAILED");
		integrities.set(spec, entry?.integrity);
	}
	for (const [path, { version, integrity }] of Object.entries(packages)) {
		const name = packageName(path);
		const expected = integrities.get(`${name}@${version}`);
		if (!expected) throw new CheckError("SIGNATURE_MISSING", name);
		if (integrity !== expected) throw new CheckError("INTEGRITY_MISMATCH", name);
	}
}

/**
 * Requires the acquired tree to hold locked packages only, each once, and every required one.
 * Returns the locations that the offline install must reproduce, optional packages included.
 */
export function checkInstalled(packages: LockPackages, installed: unknown): string[] {
	if (
		!Array.isArray(installed) ||
		new Set(installed).size !== installed.length ||
		!installed.every((path) => typeof path === "string" && Object.hasOwn(packages, path))
	)
		throw new CheckError("INSTALL_TREE_INVALID");
	const present = new Set<string>(installed);
	for (const [path, { optional }] of Object.entries(packages))
		if (optional !== true && !present.has(path))
			throw new CheckError("INSTALL_TREE_INVALID", packageName(path));
	return [...present];
}

const clean = (result: ChildResult | undefined): result is ChildResult =>
	result?.status === 0 && !result.timedOut && !result.truncated && result.stderr === "";

const inside = (module: unknown, name: string) =>
	typeof module === "string" && module.startsWith(`/consumer/node_modules/${name}/`);

function output(result: ChildResult): unknown {
	try {
		return JSON.parse(result.stdout);
	} catch {
		return undefined;
	}
}

export function checkQuickstart(result: ChildResult | undefined): void {
	if (!clean(result) || result.stdout !== "ALLOWED\nNOT_GRANTED\n")
		throw new CheckError("QUICKSTART_FAILED", CORE);
}

/** Checks the allowed and the denied decision as values, and which module made them. */
export function checkDecisions(result: ChildResult | undefined): void {
	const found = (clean(result) ? output(result) : undefined) as
		| {
				read?: { allowed?: unknown; code?: unknown };
				edit?: { allowed?: unknown; code?: unknown };
				module?: unknown;
		  }
		| null
		| undefined;
	if (
		found?.read?.allowed !== true ||
		found.read.code !== "ALLOWED" ||
		found.edit?.allowed !== false ||
		found.edit.code !== "NOT_GRANTED" ||
		!inside(found.module, CORE)
	)
		throw new CheckError("DECISION_FAILED", CORE);
}

export function checkRoots(result: ChildResult | undefined, published: readonly Recorded[]): void {
	const found = clean(result) ? output(result) : undefined;
	if (!Array.isArray(found) || found.length !== published.length)
		throw new CheckError("ROOT_IMPORT_FAILED");
	for (const [index, { name, version }] of published.entries()) {
		const root = found[index] as Record<string, unknown> | null;
		if (
			root?.name !== name ||
			root.version !== version ||
			!inside(root.module, name) ||
			(root.type !== "function" && root.type !== "object")
		)
			throw new CheckError("ROOT_IMPORT_FAILED", name);
	}
}
