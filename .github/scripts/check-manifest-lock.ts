type DependencyMap = Record<string, string>;

type PackageManifest = {
	name?: string;
	version?: string;
	workspaces?: string[];
	dependencies?: DependencyMap;
	devDependencies?: DependencyMap;
	optionalDependencies?: DependencyMap;
	peerDependencies?: DependencyMap;
	peerDependenciesMeta?: Record<string, { optional?: boolean }>;
};

type LockfileWorkspace = {
	name?: string;
	version?: string;
	dependencies?: DependencyMap;
	devDependencies?: DependencyMap;
	optionalDependencies?: DependencyMap;
	peerDependencies?: DependencyMap;
	optionalPeers?: string[];
};

type BunLockfile = {
	lockfileVersion?: number;
	workspaces?: Record<string, LockfileWorkspace>;
};

const lockfile = Bun.JSONC.parse(await Bun.file("bun.lock").text()) as BunLockfile;
const workspaces = lockfile.workspaces ?? {};

if (lockfile.lockfileVersion !== 1 || !workspaces[""]) {
	throw new Error("Expected a Bun lockfile v1 with a root workspace entry.");
}

function canonicalMap(value: DependencyMap | undefined): string {
	return JSON.stringify(
		Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right)),
	);
}

function manifestPath(workspace: string): string {
	return workspace === "" ? "package.json" : `${workspace}/package.json`;
}

/**
 * Every workspace the root manifest globs must have a lockfile entry. Comparing only the entries
 * the lockfile already lists would let a newly added package drift in unnoticed.
 */
const rootManifest = (await Bun.file("package.json").json()) as PackageManifest;
const declared = new Set<string>([""]);
for (const pattern of rootManifest.workspaces ?? []) {
	for await (const match of new Bun.Glob(`${pattern}/package.json`).scan(".")) {
		declared.add(match.replace(/\/package\.json$/, ""));
	}
}

const locked = new Set(Object.keys(workspaces));
const missing = [...declared].filter((workspace) => !locked.has(workspace)).sort();
const extra = [...locked].filter((workspace) => !declared.has(workspace)).sort();

if (missing.length > 0) {
	throw new Error(`bun.lock is missing workspace entries: ${missing.join(", ")}.`);
}
if (extra.length > 0) {
	throw new Error(
		`bun.lock lists workspaces the root manifest does not declare: ${extra.join(", ")}.`,
	);
}

for (const workspace of [...declared].sort()) {
	const entry = workspaces[workspace] as LockfileWorkspace;
	const path = manifestPath(workspace);
	const manifest = (await Bun.file(path).json()) as PackageManifest;

	if (entry.name !== manifest.name) {
		throw new Error(`${path} name does not match its bun.lock workspace metadata.`);
	}
	// The root entry carries no version in bun.lock, so it is the only exemption. Every package
	// workspace must match exactly, including both sides being absent - skipping the comparison
	// whenever the lockfile lacks a version would let a manifest that gains one drift silently.
	if (workspace !== "" && entry.version !== manifest.version) {
		throw new Error(`${path} version does not match its bun.lock workspace metadata.`);
	}

	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	] as const) {
		if (canonicalMap(manifest[section]) !== canonicalMap(entry[section])) {
			throw new Error(`${path} ${section} does not match its bun.lock workspace metadata.`);
		}
	}

	const optionalPeers = Object.entries(manifest.peerDependenciesMeta ?? {})
		.filter(([, metadata]) => metadata.optional === true)
		.map(([name]) => name)
		.sort();
	const lockedOptionalPeers = [...(entry.optionalPeers ?? [])].sort();

	if (JSON.stringify(optionalPeers) !== JSON.stringify(lockedOptionalPeers)) {
		throw new Error(
			`${path} optional peer metadata does not match its bun.lock workspace metadata.`,
		);
	}
}

console.log(
	`package.json dependency metadata matches bun.lock across ${declared.size} workspaces.`,
);
