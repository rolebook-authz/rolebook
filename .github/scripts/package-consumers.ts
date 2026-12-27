/**
 * Packs publishable workspaces and typechecks a clean consumer against the tarballs.
 * Runtime execution is ROLEBOOK-52. This command records type and metadata results only.
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { satisfies } from "semver";
import { queryCoreVersion, stageCorePeer } from "./query-consumer";
import { nonWorkspaceDirectories } from "./selection";

type ExportFixture = {
	readonly profile?: "server" | "browser";
	readonly value?: string;
	readonly type?: string;
	readonly kind?: "json";
	readonly peers?: readonly string[];
	readonly optionalPeers?: readonly string[];
};

type Matrix = {
	readonly schemaVersion: number;
	readonly npmVersion?: string;
	readonly npmVersionFloor: string;
	readonly typesNode: string;
	readonly externalPeers: Readonly<Record<string, string>>;
	/** Further versions of an external peer to check beside its pin, such as the ends of its range. */
	readonly externalPeerVariants?: PeerVariants;
	readonly exports: Readonly<Record<string, Readonly<Record<string, ExportFixture>>>>;
};

type PeerVariants = Readonly<Record<string, readonly string[]>>;

type Manifest = {
	name?: string;
	version?: string;
	private?: boolean;
	license?: string;
	workspaces?: string[];
	exports?: unknown;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	devDependencies?: Record<string, string>;
	peerDependenciesMeta?: Record<string, unknown>;
	overrides?: Record<string, unknown>;
	publishConfig?: Record<string, unknown>;
};

type PackageInfo = {
	readonly directory: string;
	readonly manifest: Manifest;
	readonly name: string;
};

export type PackageConsumerResult = {
	readonly schemaVersion: 1;
	readonly ok: boolean;
	readonly skipped: boolean;
	readonly commit: string;
	readonly tools: Readonly<Record<string, string>>;
	readonly packages: readonly {
		readonly name: string;
		readonly version: string;
		readonly sha256: string;
	}[];
	readonly matrix: readonly string[];
	readonly exitCodes: Readonly<Record<string, number>>;
	readonly failures: readonly string[];
};

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const defaultFixtureRoot = resolve(scriptDirectory, "../fixtures/package-consumers");
const defaultMatrixPath = resolve(scriptDirectory, "../ci/package-consumers.json");

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

async function spawn(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([command, ...args], {
		cwd,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

const TAR_DIAGNOSTIC_LIMIT = 2_000;

type RunTar = (
	args: readonly string[],
	cwd: string,
) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;

/**
 * Runs `tar` on a packed archive and returns its stdout. A failed `tar` can still print a valid
 * manifest or a plausible listing, or leave part of a directory, so any nonzero exit throws.
 */
async function readArchive(
	runTar: RunTar,
	name: string,
	operation: "manifest read" | "extraction" | "file listing",
	args: readonly string[],
	cwd: string,
): Promise<string> {
	const result = await runTar(args, cwd);
	if (result.exitCode !== 0) {
		const stderr = result.stderr.trim() || "no diagnostic on stderr";
		const diagnostic =
			stderr.length > TAR_DIAGNOSTIC_LIMIT
				? `${stderr.slice(0, TAR_DIAGNOSTIC_LIMIT)}\n[truncated]`
				: stderr;
		throw new Error(
			`${name}: tar ${operation} failed with exit code ${result.exitCode}\n${diagnostic}`,
		);
	}
	return result.stdout;
}

/** A check that reports into its own list, so the report order does not depend on timing. */
type Job = (failures: string[]) => Promise<void>;

/** How many consumers install and type-check at once. Each one works in its own directory. */
const JOBS = Math.min(4, availableParallelism());

/**
 * Runs the jobs, at most `limit` at a time, and returns their failures in the order of `jobs`. When
 * a job throws, no further job starts, and its message is reported once every running job has
 * ended: the caller then removes the directories they work in.
 */
export async function runJobs(jobs: readonly Job[], limit = JOBS): Promise<string[]> {
	const reports = jobs.map((): string[] => []);
	let next = 0;
	let stopped = false;
	const worker = async () => {
		while (!stopped && next < jobs.length) {
			const index = next++;
			const report = reports[index] ?? [];
			try {
				await jobs[index]?.(report);
			} catch (error) {
				stopped = true;
				report.push(error instanceof Error ? error.message : String(error));
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, limit) }, worker));
	return reports.flat();
}

export function unresolvedSpecifiers(manifest: Manifest): string[] {
	const problems: string[] = [];
	for (const field of [
		"dependencies",
		"optionalDependencies",
		"peerDependencies",
		"devDependencies",
	] as const) {
		for (const [name, range] of Object.entries(manifest[field] ?? {})) {
			if (range.startsWith("workspace:") || range.startsWith("file:")) {
				problems.push(`${manifest.name ?? "package"} ${field}.${name} is ${range}`);
			}
		}
	}
	return problems;
}

/**
 * The unscoped npm name `rolebook` belongs to an unrelated project. Core is `@rolebook/core`, so a
 * packed manifest must not depend on `rolebook`, and no packed declaration, module, generated
 * scaffold or README example may import it. The `rolebook` binary of `@rolebook/cli` is a command name, not a
 * dependency, and wire tags such as `"rolebook/core-v4"` are never import specifiers.
 */
const UNSCOPED_CORE = "rolebook";
const UNSCOPED_CORE_SPECIFIER =
	/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+|declare\s+module\s+)(["'`])rolebook(?:\/[^"'`\s]*)?\1/;
const SCANNED_FILE = /\.(?:[cm]?js|[cm]?ts|tsx|json|md)$/;

export function unscopedCoreManifestFailures(manifest: Manifest): string[] {
	const label = manifest.name ?? "package";
	const fields: [string, unknown][] = [
		["dependencies", manifest.dependencies],
		["optionalDependencies", manifest.optionalDependencies],
		["peerDependencies", manifest.peerDependencies],
		["devDependencies", manifest.devDependencies],
		["peerDependenciesMeta", manifest.peerDependenciesMeta],
		["overrides", manifest.overrides],
		...Object.entries(manifest.publishConfig ?? {}).map(([key, value]): [string, unknown] => [
			`publishConfig.${key}`,
			value,
		]),
	];
	return fields
		.filter(([, value]) => value !== null && typeof value === "object")
		.filter(([, value]) => Object.hasOwn(value as object, UNSCOPED_CORE))
		.map(
			([field]) =>
				`${label}: ${field}.${UNSCOPED_CORE} names the unrelated npm package; depend on @rolebook/core`,
		);
}

/** Packed files that import the unscoped `rolebook` package, as `path` relative to the package. */
export function unscopedCoreSourceFailures(
	label: string,
	files: readonly { readonly path: string; readonly text: string }[],
): string[] {
	return files
		.filter((file) => SCANNED_FILE.test(file.path) && UNSCOPED_CORE_SPECIFIER.test(file.text))
		.map(
			(file) =>
				`${label}: ${file.path} imports the unrelated npm package rolebook; import @rolebook/core`,
		);
}

/**
 * What the packed AI packages may import, in declarations and in modules. The engine and the MCP
 * package work without any AI framework, and each framework package knows only its own.
 */
const AI_PACKAGE_IMPORTS: Readonly<Record<string, readonly string[]>> = {
	"@rolebook/ai": ["@rolebook/core", "@rolebook/guardrails", "@rolebook/sharing"],
	"@rolebook/mcp": ["@rolebook/ai"],
	"@rolebook/tanstack-ai": ["@rolebook/ai", "@tanstack/ai"],
	"@rolebook/vercel-ai-sdk": ["@rolebook/ai", "ai"],
};
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"'\s]+)\1/g;

/** Imports of a packed AI package beyond the packages it may load or name in a type. */
export function aiPackageImportFailures(
	label: string,
	files: readonly { readonly path: string; readonly text: string }[],
): string[] {
	const allowed = AI_PACKAGE_IMPORTS[label];
	if (!allowed) return [];
	return files
		.filter((file) => /\.(?:[cm]?js|d\.[cm]?ts)$/.test(file.path))
		.flatMap((file) =>
			[...file.text.matchAll(IMPORT_SPECIFIER)]
				.map((match) => match[2] ?? "")
				.filter(
					(specifier) =>
						!specifier.startsWith("./") &&
						!allowed.some((name) => specifier === name || specifier.startsWith(`${name}/`)),
				)
				.map((specifier) => `${label}: ${file.path} imports ${specifier}`),
		);
}

function packedFiles(directory: string): { path: string; text: string }[] {
	return readdirSync(directory, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.filter((path) => SCANNED_FILE.test(path))
		.map((path) => ({ path: relative(directory, path), text: readFileSync(path, "utf8") }));
}

function exportKeys(value: unknown): string[] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return ["."];
	const keys = Object.keys(value as Record<string, unknown>).filter((key) => key.startsWith("."));
	return keys.length > 0 ? keys : ["."];
}

export function workspacePackages(root: string): PackageInfo[] {
	const rootManifest = readJson<Manifest>(join(root, "package.json"));
	const directories = ["."];
	for (const pattern of rootManifest.workspaces ?? []) {
		const glob = new Bun.Glob(`${pattern}/package.json`);
		for (const match of glob.scanSync({ cwd: root })) {
			directories.push(match.replace(/\/package\.json$/, ""));
		}
	}
	return directories
		.map((directory) => {
			const manifest = readJson<Manifest>(join(root, directory, "package.json"));
			return { directory, manifest, name: manifest.name ?? directory };
		})
		.filter((pkg) => pkg.manifest.private !== true);
}

function dependencyNames(manifest: Manifest): string[] {
	return [
		...Object.keys(manifest.dependencies ?? {}),
		...Object.keys(manifest.optionalDependencies ?? {}),
		...Object.keys(manifest.peerDependencies ?? {}),
		...Object.keys(manifest.devDependencies ?? {}),
	];
}

export function buildOrder(
	packages: readonly PackageInfo[],
	selected: ReadonlySet<string>,
): PackageInfo[] {
	const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
	const wanted = new Set<string>();
	const visit = (name: string) => {
		if (wanted.has(name)) return;
		const pkg = byName.get(name);
		if (!pkg) return;
		wanted.add(name);
		for (const dep of dependencyNames(pkg.manifest)) visit(dep);
	};
	for (const name of selected) visit(name);
	const pending = packages.filter((pkg) => wanted.has(pkg.name));
	const ordered: PackageInfo[] = [];
	const placed = new Set<string>();
	while (pending.length > 0) {
		const index = pending.findIndex((pkg) =>
			dependencyNames(pkg.manifest).every((dep) => !wanted.has(dep) || placed.has(dep)),
		);
		if (index < 0) {
			throw new Error(`Workspace build cycle among ${pending.map((pkg) => pkg.name).join(", ")}`);
		}
		const [pkg] = pending.splice(index, 1);
		if (!pkg) break;
		ordered.push(pkg);
		placed.add(pkg.name);
	}
	return ordered;
}

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function pack(root: string, pkg: PackageInfo, destination: string): Promise<string> {
	mkdirSync(destination, { recursive: true });
	const result = await spawn(
		process.execPath,
		["pm", "pack", "--destination", destination, "--ignore-scripts"],
		join(root, pkg.directory),
	);
	if (result.exitCode !== 0) {
		throw new Error(`${pkg.name}: bun pm pack failed\n${result.stderr || result.stdout}`);
	}
	const matches = [...result.stdout.matchAll(/^(\/\S+\.tgz)$/gm)].map((match) => match[1]);
	const tarball = matches.at(-1);
	if (!tarball) throw new Error(`${pkg.name}: bun pm pack did not report a tarball`);
	return tarball;
}

async function toolVersion(command: string, args: readonly string[]): Promise<string> {
	const result = await spawn(command, args, process.cwd());
	return (result.stdout || result.stderr).trim().split("\n")[0] ?? "unknown";
}

function compareVersions(actual: string, floor: string): boolean {
	const parse = (value: string) => value.split(".").map((part) => Number.parseInt(part, 10) || 0);
	const left = parse(actual);
	const right = parse(floor);
	for (let index = 0; index < 3; index += 1) {
		const a = left[index] ?? 0;
		const b = right[index] ?? 0;
		if (a > b) return true;
		if (a < b) return false;
	}
	return true;
}

function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
	return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? "");
}

/**
 * The external peer versions to install for `names`: every pin, then one set for each variant with
 * the other peers at their pins. The suffix tells the consumers apart and is empty for the pins.
 */
export function peerVersionSets(
	names: readonly string[],
	matrix: Pick<Matrix, "externalPeers" | "externalPeerVariants">,
): { readonly suffix: string; readonly versions: Readonly<Record<string, string>> }[] {
	const pins = Object.fromEntries(names.map((name) => [name, matrix.externalPeers[name] ?? ""]));
	return [
		{ suffix: "", versions: pins },
		...names.flatMap((name) =>
			(matrix.externalPeerVariants?.[name] ?? []).map((version) => ({
				suffix: `-${version}`,
				versions: { ...pins, [name]: version },
			})),
		),
	];
}

type ConsumerFile = {
	name: string;
	contents: string;
	profile: "server" | "browser";
	json: boolean;
	peers: readonly string[];
	optionalPeers: readonly string[];
};

export function consumerFixtures(
	selected: readonly PackageInfo[],
	matrix: Matrix,
	fixtureRoot: string,
): ConsumerFile[] {
	const valueTemplate = readFileSync(join(fixtureRoot, "value-entry.ts.template"), "utf8");
	const jsonNode = readFileSync(join(fixtureRoot, "json-nodenext.ts.template"), "utf8");
	const jsonBundler = readFileSync(join(fixtureRoot, "json-bundler.ts.template"), "utf8");
	const files: ConsumerFile[] = [];
	for (const pkg of selected) {
		const mapped = matrix.exports[pkg.name] ?? {};
		for (const [subpath, fixture] of Object.entries(mapped)) {
			const specifier = subpath === "." ? pkg.name : `${pkg.name}${subpath.slice(1)}`;
			const profile = fixture.profile ?? "server";
			if (fixture.kind === "json") {
				const slug = pkg.name.replaceAll("@", "").replaceAll("/", "-");
				files.push({
					name: `${slug}-json.nodenext.ts`,
					contents: renderTemplate(jsonNode, { specifier }),
					profile,
					json: true,
					peers: [],
					optionalPeers: [],
				});
				files.push({
					name: `${slug}-json.bundler.ts`,
					contents: renderTemplate(jsonBundler, { specifier }),
					profile,
					json: true,
					peers: [],
					optionalPeers: [],
				});
				continue;
			}
			if (!fixture.value) throw new Error(`${pkg.name} ${subpath} fixture has no value import`);
			const typeImport = fixture.type ? `import type { ${fixture.type} } from "${specifier}";` : "";
			const typeExpr = fixture.type ?? `typeof ${fixture.value}`;
			const slug = `${pkg.name.replaceAll("@", "").replaceAll("/", "-")}${
				subpath === "." ? "" : `-${subpath.slice(2).replaceAll("/", "-")}`
			}`;
			files.push({
				name: `${slug}.ts`,
				contents: renderTemplate(valueTemplate, {
					value: fixture.value,
					specifier,
					typeImport,
					typeExpr,
				}),
				profile,
				json: false,
				peers: fixture.peers ?? [],
				optionalPeers: fixture.optionalPeers ?? [],
			});
			for (const peer of fixture.peers ?? []) {
				if (!matrix.externalPeers[peer]) {
					throw new Error(`${pkg.name} fixture peer ${peer} has no pinned version`);
				}
			}
			for (const peer of fixture.optionalPeers ?? []) {
				if (!matrix.externalPeers[peer]) {
					throw new Error(`${pkg.name} optional peer ${peer} has no pinned version`);
				}
			}
		}
	}
	return files;
}

function writeTsconfig(
	fixtureRoot: string,
	baseName: string,
	files: readonly string[],
	browser: boolean,
	json: boolean,
	destination: string,
	overrides?: Readonly<Record<string, unknown>>,
) {
	const base = readJson<{ compilerOptions: Record<string, unknown>; files: string[] }>(
		join(fixtureRoot, baseName),
	);
	const browserOptions = readJson<{ compilerOptions: Record<string, unknown> }>(
		join(fixtureRoot, "browser.options.json"),
	);
	const compilerOptions = { ...base.compilerOptions };
	if (browser) Object.assign(compilerOptions, browserOptions.compilerOptions);
	if (json) compilerOptions.resolveJsonModule = true;
	if (overrides) Object.assign(compilerOptions, overrides);
	writeFileSync(destination, `${JSON.stringify({ compilerOptions, files }, null, 2)}\n`);
}

export function assertOutsideCheckout(name: string, installed: string, checkout: string): void {
	if (insideCheckout(installed, checkout)) {
		throw new Error(`${name} resolved back into the checkout at ${installed}`);
	}
}

function insideCheckout(path: string, checkout: string): boolean {
	const resolved = realpathSync(path);
	const root = realpathSync(checkout);
	const rel = relative(root, resolved);
	return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

/**
 * `legacy` skips peer resolution, for consumers that install a whole closure side by side. `normal`
 * is npm's standard resolution, as an application gets it: required peers are installed
 * automatically and must agree, and optional peers are left out.
 */
export type PeerResolution = "legacy" | "normal";

async function npmInstall(
	consumer: string,
	npm: string,
	peerResolution: PeerResolution = "legacy",
): Promise<string> {
	const result = await spawn(
		npm,
		[
			"install",
			"--ignore-scripts",
			...(peerResolution === "legacy" ? ["--legacy-peer-deps"] : []),
			"--no-audit",
			"--no-fund",
			"--no-package-lock",
		],
		consumer,
	);
	if (result.exitCode !== 0) {
		throw new Error(`npm install failed in ${consumer}\n${result.stderr || result.stdout}`);
	}
	return `${result.stdout}\n${result.stderr}`;
}

/** Package names whose every copy must come from a packed tarball of this checkout. */
function isRolebookPackage(name: string): boolean {
	return name.startsWith("@rolebook/");
}

/** Lines of `npm install` output that report a peer conflict npm resolved by overriding it. */
export function peerWarningFailures(label: string, output: string): string[] {
	return output
		.split("\n")
		.filter((line) => /ERESOLVE|peer dep|conflicting peer|could not resolve/i.test(line))
		.map((line) => `${label}: npm install reported a peer problem: ${line.trim()}`);
}

/** Checks that `npm install` stopped on a peer conflict; `output` is undefined when it succeeded. */
export function refusedInstallFailures(
	label: string,
	peer: string,
	output: string | undefined,
): string[] {
	if (output === undefined) return [`${label}: npm installed an unsupported ${peer}`];
	if (/^npm (?:error|ERR!) code ERESOLVE$/m.test(output) && output.includes(`${peer}@`)) return [];
	return [`${label}: npm install did not end in ERESOLVE for ${peer}\n${output}`];
}

type InstalledNode = { readonly version?: string; readonly resolved?: string };

/**
 * Checks the tree npm installed for a normal-peer recipe, from the hidden lockfile
 * (`node_modules/.package-lock.json`): every `@rolebook/*` copy resolved from a
 * packed tarball rather than the registry, each is installed once, the unrelated unscoped `rolebook`
 * is not installed at all, every `required` package is at
 * the top level, each package in `versions` is there at that version, and no `absent` package is
 * anywhere in the tree.
 */
export function recipeTreeFailures(
	label: string,
	packages: Readonly<Record<string, InstalledNode>>,
	expected: {
		readonly required: readonly string[];
		readonly absent: readonly string[];
		readonly versions?: Readonly<Record<string, string>>;
	},
): string[] {
	const failures: string[] = [];
	const copies = new Map<string, string[]>();
	for (const [path, node] of Object.entries(packages)) {
		const marker = path.lastIndexOf("node_modules/");
		if (marker < 0) continue;
		const name = path.slice(marker + "node_modules/".length);
		copies.set(name, [...(copies.get(name) ?? []), path]);
		if (name === UNSCOPED_CORE)
			failures.push(`${label}: ${path} is the unrelated npm package rolebook, not @rolebook/core`);
		if (isRolebookPackage(name) && !node.resolved?.startsWith("file:"))
			failures.push(
				`${label}: ${path} resolved from ${node.resolved ?? "an unknown source"}, not a packed tarball`,
			);
	}
	for (const [name, paths] of copies)
		if (isRolebookPackage(name) && paths.length > 1)
			failures.push(`${label}: ${name} is installed ${paths.length} times (${paths.join(", ")})`);
	for (const name of expected.required)
		if (!packages[`node_modules/${name}`])
			failures.push(`${label}: ${name} is not installed at the top level`);
	for (const [name, version] of Object.entries(expected.versions ?? {})) {
		const installed = packages[`node_modules/${name}`]?.version;
		if (installed !== version)
			failures.push(`${label}: ${name} is ${installed ?? "not installed"}, expected ${version}`);
	}
	for (const name of expected.absent)
		for (const path of copies.get(name) ?? [])
			failures.push(`${label}: ${name} was installed at ${path}; the recipe must not pull it in`);
	return failures;
}

/** Browser packages that a server-only recipe must not receive. */
const UI_PACKAGES = ["@rolebook/client", "@rolebook/react", "react", "react-dom"] as const;

type EntryRef = readonly [name: string, subpath: string];

export type NormalPeerRecipe = {
	readonly label: string;
	/** The recipe runs when all of these packages are selected. */
	readonly triggers: readonly string[];
	/** The application's direct dependencies from this checkout, as the docs advertise them. */
	readonly packages: readonly string[];
	/**
	 * Registry packages the application installs beside them, at their pin (`externalPeers`). The
	 * recipe runs again for each of their variants (`externalPeerVariants`), unless `pinsOnly`.
	 */
	readonly externals: readonly string[];
	/** Set when a variant of one external does not go with the pin of another. */
	readonly pinsOnly?: boolean;
	/** Matrix entry fixtures that must typecheck. */
	readonly entries: readonly EntryRef[];
	/** Hand-written fixtures in the fixture root that must typecheck. */
	readonly fixtures: readonly string[];
	/** Matrix entry fixtures that must fail with `text`, proving the check sees a missing peer. */
	readonly control?: { readonly entries: readonly EntryRef[]; readonly text: string };
	/** A version of one external that npm must refuse with `ERESOLVE`, proving it reads the range. */
	readonly refused?: { readonly peer: string; readonly version: string };
	readonly compilerOptions?: Readonly<Record<string, unknown>>;
	/** Packages that must not be anywhere in the installed tree. */
	readonly absent: readonly string[];
};

/**
 * Advertised application recipes, installed with npm's normal peer resolution (no
 * `--legacy-peer-deps`). The consumer lists only the recipe's packages; every other packed tarball
 * is an `overrides` entry, standing in for the registry, so a transitive dependency resolves to
 * this checkout and a package nothing needs is never installed.
 */
const sharingNormalPeerRecipes: readonly NormalPeerRecipe[] = (
	["postgres", "sqlite"] as const
).flatMap((dialect): NormalPeerRecipe[] => {
	const adapter = `@rolebook/sharing-${dialect}`;
	const other = dialect === "postgres" ? "@rolebook/sharing-sqlite" : "@rolebook/sharing-postgres";
	const roots: EntryRef[] =
		dialect === "postgres"
			? [[adapter, "."]]
			: [
					[adapter, "."],
					[adapter, "./bun"],
					[adapter, "./bun-query"],
				];
	const unused = [other, "@rolebook/teams", "@libsql/client", ...UI_PACKAGES];
	const sharing = ["@rolebook/core", "@rolebook/sharing", adapter];
	return [
		{
			// `@rolebook/guardrails` is an optional peer: the root entries must not need it.
			label: `recipe-sharing-${dialect}`,
			triggers: [adapter],
			packages: sharing,
			externals: [],
			entries: roots,
			fixtures: [],
			control: {
				entries: [[adapter, "./guardrails"]],
				text: "Cannot find module '@rolebook/guardrails'",
			},
			absent: ["@rolebook/guardrails", ...unused],
		},
		{
			label: `recipe-sharing-${dialect}-guardrails`,
			triggers: [adapter],
			packages: [...sharing, "@rolebook/guardrails"],
			externals: [],
			entries: [...roots, [adapter, "./guardrails"]],
			fixtures: [`sharing-${dialect}-approval-store.ts`],
			absent: unused,
		},
		{
			label: `recipe-better-auth-${dialect}`,
			triggers: ["@rolebook/better-auth"],
			packages: [...sharing, "@rolebook/better-auth"],
			// Better Auth 1.7.14's own declarations import `bun:sqlite` types.
			externals: ["better-auth", "bun-types"],
			entries: [],
			fixtures: [`better-auth-${dialect}-only.ts`, `better-auth-${dialect}-entry.ts`],
			compilerOptions: { types: ["node", "bun-types"] },
			absent: ["@rolebook/guardrails", ...unused],
		},
	];
});

const AI_ENGINE = ["@rolebook/core", "@rolebook/guardrails", "@rolebook/sharing", "@rolebook/ai"];
/** AI packages, frameworks and other packages that an AI recipe must not receive unless it lists them. */
const AI_UNUSED = [
	"@rolebook/mcp",
	"@rolebook/tanstack-ai",
	"@rolebook/vercel-ai-sdk",
	"@ai-sdk/mcp",
	"@tanstack/ai",
	"ai",
	"@rolebook/sharing-postgres",
	"@rolebook/sharing-sqlite",
	"@rolebook/teams",
	...UI_PACKAGES,
];

/** One recipe for each AI package alone, and recipes for the combinations that must share one engine. */
const aiNormalPeerRecipes: readonly NormalPeerRecipe[] = (
	[
		{
			label: "recipe-ai",
			triggers: ["@rolebook/ai"],
			externals: [],
			entries: [
				["@rolebook/ai", "."],
				["@rolebook/ai", "./adapter"],
			],
			fixtures: ["ai-adapter.ts"],
		},
		{
			label: "recipe-mcp",
			triggers: ["@rolebook/mcp"],
			adapters: ["@rolebook/mcp"],
			externals: [],
			entries: [["@rolebook/mcp", "."]],
			fixtures: [],
		},
		{
			label: "recipe-vercel-ai-sdk",
			triggers: ["@rolebook/vercel-ai-sdk"],
			adapters: ["@rolebook/vercel-ai-sdk"],
			// The SDK's own declarations import `json-schema` types.
			externals: ["ai", "@types/json-schema", "zod"],
			entries: [["@rolebook/vercel-ai-sdk", "."]],
			fixtures: [],
			// AI SDK 6 is supported from 6.0.202.
			refused: { peer: "ai", version: "6.0.201" },
		},
		{
			label: "recipe-vercel-ai-sdk-mcp-client",
			triggers: ["@rolebook/vercel-ai-sdk"],
			adapters: ["@rolebook/vercel-ai-sdk"],
			// `@ai-sdk/mcp` 2 goes with AI SDK 7 only.
			externals: ["ai", "@ai-sdk/mcp", "@types/json-schema", "zod"],
			pinsOnly: true,
			entries: [],
			fixtures: ["ai-mcp-client.ts"],
		},
		{
			label: "recipe-tanstack-ai",
			triggers: ["@rolebook/tanstack-ai"],
			adapters: ["@rolebook/tanstack-ai"],
			externals: ["@tanstack/ai"],
			entries: [["@rolebook/tanstack-ai", "."]],
			fixtures: [],
			refused: { peer: "@tanstack/ai", version: "1.15.0" },
		},
		{
			label: "recipe-ai-adapters",
			// The engine alone selects no adapter, and an adapter alone does not select the others.
			triggers: [
				"@rolebook/ai",
				"@rolebook/mcp",
				"@rolebook/tanstack-ai",
				"@rolebook/vercel-ai-sdk",
			],
			adapters: ["@rolebook/mcp", "@rolebook/tanstack-ai", "@rolebook/vercel-ai-sdk"],
			externals: ["ai", "@tanstack/ai", "@types/json-schema", "zod"],
			entries: [],
			fixtures: ["ai-adapters.ts"],
		},
	] as const satisfies readonly (Omit<NormalPeerRecipe, "packages" | "absent"> & {
		readonly adapters?: readonly string[];
	})[]
).map((recipe): NormalPeerRecipe => {
	const {
		adapters = [],
		...rest
	}: { readonly adapters?: readonly string[] } & Omit<NormalPeerRecipe, "packages" | "absent"> =
		recipe;
	const packages = [...AI_ENGINE, ...adapters];
	const installed = new Set([...packages, ...rest.externals]);
	return { ...rest, packages, absent: AI_UNUSED.filter((name) => !installed.has(name)) };
});

export const NORMAL_PEER_RECIPES: readonly NormalPeerRecipe[] = [
	...sharingNormalPeerRecipes,
	...aiNormalPeerRecipes,
	{
		label: "recipe-core-query-analysis",
		triggers: ["@rolebook/core"],
		packages: ["@rolebook/core"],
		externals: [],
		entries: [
			["@rolebook/core", "."],
			["@rolebook/core", "./query-analysis"],
		],
		fixtures: ["core-query-analysis.ts"],
		absent: [
			"@rolebook/query-postgres",
			"@rolebook/sharing",
			"@rolebook/guardrails",
			"@rolebook/teams",
			...UI_PACKAGES,
		],
	},
	{
		// npm never installs an optional peer by itself, so the application lists hono directly.
		label: "recipe-core-hono",
		triggers: ["@rolebook/core"],
		packages: ["@rolebook/core"],
		externals: ["hono"],
		entries: [["@rolebook/core", "./middleware/hono"]],
		fixtures: [],
		// Hono 5 is supported from 5.0.3.
		refused: { peer: "hono", version: "5.0.2" },
		absent: [
			"@rolebook/query-postgres",
			"@rolebook/sharing",
			"@rolebook/guardrails",
			"@rolebook/teams",
			...UI_PACKAGES,
		],
	},
	{
		label: "recipe-server-hono",
		triggers: ["@rolebook/server"],
		packages: ["@rolebook/core", "@rolebook/sharing", "@rolebook/server"],
		externals: ["hono"],
		entries: [["@rolebook/server", "./hono"]],
		fixtures: [],
		absent: ["@rolebook/query-postgres", "@rolebook/guardrails", "@rolebook/teams", ...UI_PACKAGES],
	},
	{
		label: "recipe-better-auth-drizzle",
		triggers: ["@rolebook/better-auth"],
		packages: [
			"@rolebook/core",
			"@rolebook/sharing",
			"@rolebook/sharing-postgres",
			"@rolebook/better-auth",
		],
		// `drizzle-orm/node-postgres` needs `pg`; Better Auth's own declarations need `bun:sqlite`.
		externals: ["better-auth", "drizzle-orm", "pg", "bun-types"],
		entries: [["@rolebook/better-auth", "./drizzle"]],
		fixtures: [],
		// Drizzle 1.0 is supported from rc.6, the first candidate that exports `PgDatabase`.
		refused: { peer: "drizzle-orm", version: "1.0.0-rc.5" },
		compilerOptions: { types: ["node", "bun-types"] },
		absent: [
			"@rolebook/sharing-sqlite",
			"@rolebook/guardrails",
			"@rolebook/teams",
			"@libsql/client",
			...UI_PACKAGES,
		],
	},
	{
		label: "recipe-query-postgres",
		triggers: ["@rolebook/query-postgres"],
		packages: ["@rolebook/core", "@rolebook/query-postgres"],
		externals: ["pg"],
		entries: [["@rolebook/query-postgres", "."]],
		fixtures: ["query-postgres.ts"],
		// Re-exported executors must have portable declarations in both resolutions.
		compilerOptions: {
			noEmit: false,
			declaration: true,
			emitDeclarationOnly: true,
			outDir: "declarations",
		},
		absent: [
			"@rolebook/query-testkit",
			"@rolebook/sharing",
			"@rolebook/sharing-postgres",
			"@rolebook/guardrails",
			"@rolebook/teams",
			...UI_PACKAGES,
		],
	},
];

/** The recipes for a selection. Each package they list must then have been packed. */
export const applicableRecipes = (selected: ReadonlySet<string>): readonly NormalPeerRecipe[] =>
	NORMAL_PEER_RECIPES.filter(({ triggers }) => triggers.every((name) => selected.has(name)));

async function typecheck(
	tsc: string,
	consumer: string,
	config: string,
): Promise<{ exitCode: number; output: string }> {
	const result = await spawn(tsc, ["-p", config, "--pretty", "false"], consumer);
	return { exitCode: result.exitCode, output: `${result.stdout}\n${result.stderr}` };
}

export async function verifyPackageConsumers(options: {
	readonly root: string;
	readonly mode:
		| { readonly kind: "all" }
		| { readonly kind: "packages"; readonly names: readonly string[] }
		| { readonly kind: "selection"; readonly directories: readonly string[] };
	readonly matrixPath?: string;
	readonly fixtureRoot?: string;
	readonly toolsRoot?: string;
	readonly keep?: boolean;
	readonly resultPath?: string;
	/** Test hook: the parent of the work directory. Defaults to the system temporary directory. */
	readonly tempParent?: string;
	/** Test hook: runs `tar` for the archive reads. Defaults to the real command. */
	readonly runTar?: RunTar;
}): Promise<PackageConsumerResult> {
	const root = resolve(options.root);
	const toolsRoot = options.toolsRoot ?? resolve(scriptDirectory, "../..");
	const matrix = readJson<Matrix>(options.matrixPath ?? defaultMatrixPath);
	const fixtureRoot = options.fixtureRoot ?? defaultFixtureRoot;
	const failures: string[] = [];
	const exitCodes: Record<string, number> = {};
	const packed: { name: string; version: string; sha256: string; tarball: string }[] = [];
	const runTar = options.runTar ?? ((args, cwd) => spawn("tar", args, cwd));
	const directory = mkdtempSync(
		join(options.tempParent ?? tmpdir(), "rolebook-package-consumers-"),
	);
	let skipped = false;
	try {
		const npmVersion = await toolVersion("npm", ["--version"]);
		if (matrix.npmVersion && npmVersion !== matrix.npmVersion) {
			throw new Error(`npm ${npmVersion} is not the pinned version ${matrix.npmVersion}.`);
		}
		if (!compareVersions(npmVersion, matrix.npmVersionFloor)) {
			throw new Error(
				`npm ${npmVersion} is older than the pinned floor ${matrix.npmVersionFloor}.`,
			);
		}
		const packages = workspacePackages(root);
		const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
		const byDirectory = new Map(packages.map((pkg) => [pkg.directory, pkg]));
		let selected: PackageInfo[];
		if (options.mode.kind === "all") selected = [...packages];
		else if (options.mode.kind === "packages") {
			selected = options.mode.names.map((name) => {
				const pkg = byName.get(name);
				if (!pkg) throw new Error(`Unknown package ${name}.`);
				return pkg;
			});
		} else {
			const known = new Set(packages.map((pkg) => pkg.directory));
			for (const pattern of readJson<Manifest>(join(root, "package.json")).workspaces ?? []) {
				for (const match of new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })) {
					known.add(match.replace(/\/package\.json$/, ""));
				}
			}
			// Separate apps and native SDKs, as affected.json declares them.
			const ignored = nonWorkspaceDirectories();
			const unknown = options.mode.directories.filter(
				(dir) => !known.has(dir) && !ignored.has(dir),
			);
			if (unknown.length > 0) {
				throw new Error(`Unknown workspace directories: ${unknown.join(", ")}`);
			}
			const chosen = options.mode.directories.filter((dir) => byDirectory.has(dir));
			// Until ROLEBOOK-50, any publishable selection verifies the whole family.
			selected = chosen.length === 0 ? [] : [...packages];
			skipped = chosen.length === 0;
		}
		const names = new Set(selected.map((pkg) => pkg.name));
		const candidate = await queryCoreVersion(root, names);
		const core = byName.get("@rolebook/core");
		// Check the same Core version that the disposable consumer tarball will contain.
		if (candidate && core) core.manifest.version = candidate;
		if (!skipped) {
			failures.push(
				...peerRangeFailures(selected, matrix.externalPeers, matrix.externalPeerVariants),
			);
			failures.push(...dependencyRangeFailures(packages, selected));
			if (failures.length > 0) throw new Error(failures.join("\n"));
		}
		if (skipped) {
			const result: PackageConsumerResult = {
				schemaVersion: 1,
				ok: true,
				skipped: true,
				commit: await toolVersion("git", ["rev-parse", "HEAD"]),
				tools: { npm: npmVersion },
				packages: [],
				matrix: [],
				exitCodes: {},
				failures: [],
			};
			if (options.resultPath)
				writeFileSync(options.resultPath, `${JSON.stringify(result, null, 2)}\n`);
			return result;
		}
		for (const pkg of selected) {
			const keys = exportKeys(pkg.manifest.exports);
			const mapped = matrix.exports[pkg.name];
			if (!mapped) {
				failures.push(`${pkg.name}: no fixture mapping`);
				continue;
			}
			for (const key of keys) {
				if (!mapped[key]) failures.push(`${pkg.name}: export ${key} has no fixture mapping`);
			}
		}
		if (failures.length > 0) throw new Error(failures.join("\n"));
		const ordered = buildOrder(packages, names);
		const lints: Job[] = [];
		for (const pkg of ordered) {
			const built = await spawn(process.execPath, ["run", "build"], join(root, pkg.directory));
			exitCodes[`build:${pkg.name}`] = built.exitCode;
			if (built.exitCode !== 0) {
				throw new Error(`${pkg.name}: build failed\n${built.stderr || built.stdout}`);
			}
			const archive = await pack(root, pkg, join(directory, "tarballs"));
			const tarball = candidate && pkg === core ? stageCorePeer(archive, candidate) : archive;
			const packedManifest = JSON.parse(
				await readArchive(
					runTar,
					pkg.name,
					"manifest read",
					["-xOf", tarball, "package/package.json"],
					root,
				),
			) as Manifest;
			failures.push(...unresolvedSpecifiers(packedManifest));
			failures.push(...unscopedCoreManifestFailures(packedManifest));
			const unpacked = join(directory, "unpacked", pkg.directory);
			mkdirSync(unpacked, { recursive: true });
			await readArchive(runTar, pkg.name, "extraction", ["-xzf", tarball, "-C", unpacked], root);
			const sources = packedFiles(join(unpacked, "package"));
			failures.push(...unscopedCoreSourceFailures(pkg.name, sources));
			failures.push(...aiPackageImportFailures(pkg.name, sources));
			const archiveFiles = (
				await readArchive(runTar, pkg.name, "file listing", ["-tzf", tarball], root)
			)
				.split("\n")
				.map((line) => line.replace(/^package\//, ""))
				.filter(Boolean);
			const targets: string[] = [];
			const walk = (value: unknown) => {
				if (typeof value === "string" && value.startsWith("./")) targets.push(value.slice(2));
				else if (value && typeof value === "object")
					for (const nested of Object.values(value)) walk(nested);
			};
			walk(pkg.manifest.exports);
			for (const target of targets) {
				if (!archiveFiles.includes(target))
					failures.push(`${pkg.name}: export target ${target} is not in the tarball`);
			}
			const digest = sha256File(tarball);
			packed.push({
				name: pkg.name,
				version: pkg.manifest.version ?? "0.0.0",
				sha256: digest,
				tarball,
			});
			lints.push(async (report) => {
				const publint = await spawn(
					join(toolsRoot, "node_modules/.bin/publint"),
					["run", tarball, "--strict", "--pack", "false"],
					root,
				);
				exitCodes[`publint:${pkg.name}`] = publint.exitCode;
				if (publint.exitCode !== 0) {
					report.push(`${pkg.name}: publint\n${publint.stdout}\n${publint.stderr}`);
				}
				const attwArgs = [tarball, "--profile", "esm-only", "--format", "json"];
				if (pkg.name === "@rolebook/http") attwArgs.push("--exclude-entrypoints", "openapi.json");
				const attw = await spawn(join(toolsRoot, "node_modules/.bin/attw"), attwArgs, root);
				exitCodes[`attw:${pkg.name}`] = attw.exitCode;
				if (attw.exitCode !== 0) report.push(`${pkg.name}: attw\n${attw.stdout}\n${attw.stderr}`);
			});
		}
		failures.push(...(await runJobs(lints)));
		if (failures.length > 0) throw new Error(failures.join("\n"));

		const tarballOf = new Map(packed.map((pkg) => [pkg.name, pkg.tarball]));
		const localDependencies = (names: readonly string[]) =>
			Object.fromEntries(
				names
					.filter((name) => tarballOf.has(name))
					.map((name) => [name, `file:${tarballOf.get(name)}`]),
			);
		const closureNames = ordered.map((pkg) => pkg.name);

		type CheckFile = {
			name: string;
			contents: string;
			profile: "server" | "browser";
			json: boolean;
		};

		const install = async (
			label: string,
			names: readonly string[],
			extra: Readonly<Record<string, string>>,
			peerResolution: PeerResolution = "legacy",
			overrides?: Readonly<Record<string, string>>,
		): Promise<{ consumer: string; output: string }> => {
			const consumer = join(directory, label);
			mkdirSync(consumer, { recursive: true });
			const dependencies = { ...localDependencies(names), ...extra };
			const manifest = {
				name: label,
				private: true,
				type: "module",
				dependencies,
				...(overrides && Object.keys(overrides).length > 0 ? { overrides } : {}),
			};
			writeFileSync(join(consumer, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
			const output = await npmInstall(consumer, "npm", peerResolution);
			for (const name of Object.keys(dependencies)) {
				const installed = join(consumer, "node_modules", ...name.split("/"));
				assertOutsideCheckout(name, installed, root);
			}
			return { consumer, output };
		};

		const check = async (
			report: string[],
			label: string,
			consumer: string,
			files: readonly CheckFile[],
			expectFailure: boolean,
			compilerOptions?: Readonly<Record<string, unknown>>,
			expectedText?: string,
		) => {
			for (const profile of ["server", "browser"] as const) {
				for (const resolution of ["nodenext", "bundler"] as const) {
					const relevant = files.filter((file) => file.profile === profile);
					if (relevant.length === 0) continue;
					const namesForResolution = relevant
						.filter((file) =>
							resolution === "bundler"
								? !file.name.endsWith(".nodenext.ts")
								: !file.name.endsWith(".bundler.ts"),
						)
						.map((file) => file.name);
					if (namesForResolution.length === 0) continue;
					for (const file of relevant) {
						if (resolution === "nodenext" && file.name.endsWith(".bundler.ts")) continue;
						if (resolution === "bundler" && file.name.endsWith(".nodenext.ts")) continue;
						writeFileSync(join(consumer, file.name), file.contents);
					}
					const config = `${label}.${resolution}-${profile}.json`;
					writeTsconfig(
						fixtureRoot,
						resolution === "nodenext" ? "nodenext.tsconfig.json" : "bundler.tsconfig.json",
						namesForResolution,
						profile === "browser",
						relevant.some((file) => file.json),
						join(consumer, config),
						compilerOptions,
					);
					const checked = await typecheck(
						join(toolsRoot, "node_modules/.bin/tsc"),
						consumer,
						config,
					);
					exitCodes[`${label}:${resolution}:${profile}`] = checked.exitCode;
					const failed = checked.exitCode !== 0;
					const wrongFailure =
						expectFailure && expectedText && !checked.output.includes(expectedText);
					if (failed !== expectFailure || wrongFailure) {
						report.push(
							`${label} ${resolution} ${profile} ${expectFailure ? "was expected to fail" : "failed"}${expectedText ? ` with ${expectedText}` : ""}\n${checked.output}`,
						);
					}
				}
			}
		};

		const installAndCheck = async (
			report: string[],
			label: string,
			names: readonly string[],
			extra: Readonly<Record<string, string>>,
			files: readonly CheckFile[],
			expectFailure: boolean,
			compilerOptions?: Readonly<Record<string, unknown>>,
			expectedText?: string,
		) => {
			const { consumer } = await install(label, names, extra);
			await check(report, label, consumer, files, expectFailure, compilerOptions, expectedText);
		};

		const jobs: Job[] = [];
		const files = consumerFixtures(selected, matrix, fixtureRoot);
		const peers: Record<string, string> = { "@types/node": matrix.typesNode };
		jobs.push(async (report) => {
			await installAndCheck(
				report,
				"family",
				closureNames,
				peers,
				files.filter((file) => file.peers.length === 0 && file.optionalPeers.length === 0),
				false,
			);
		});
		const peerGroups = new Map<string, typeof files>();
		for (const file of files) {
			const names = [...file.peers, ...file.optionalPeers];
			if (names.length === 0) continue;
			const key = names.join("+");
			const group = peerGroups.get(key) ?? [];
			group.push(file);
			peerGroups.set(key, group);
		}
		for (const [key, group] of peerGroups) {
			const extra: Record<string, string> = {};
			const withTypes = [...group];
			const compilerOptions: Record<string, unknown> = {};
			if (key.includes("better-auth")) {
				extra["bun-types"] = matrix.externalPeers["bun-types"] ?? "";
				compilerOptions.types = ["bun-types"];
			}
			if (key.includes("@clerk/backend")) {
				compilerOptions.lib = ["ES2022", "DOM"];
				withTypes.push({
					name: "clerk-ambient.d.ts",
					contents: [
						'declare module "@zxcvbn-ts/core" {}',
						'declare module "@zxcvbn-ts/language-common" {}',
						'declare module "@base-org/account" {}',
						'declare module "@coinbase/wallet-sdk" {}',
						'declare module "@stripe/stripe-js" {}',
						"",
					].join("\n"),
					profile: "server",
					json: false,
					peers: [],
					optionalPeers: [],
				});
				withTypes.push({
					name: "clerk-global.ts",
					contents:
						"export {};\ndeclare global {\n\tinterface ClerkAppearanceRegistry {\n\t\ttheme: unknown;\n\t}\n}\n",
					profile: "server",
					json: false,
					peers: [],
					optionalPeers: [],
				});
			}
			for (const { suffix, versions } of peerVersionSets(key.split("+"), matrix)) {
				jobs.push(async (report) => {
					await installAndCheck(
						report,
						`peers-${key.replaceAll("@", "").replaceAll("/", "-")}${suffix}`,
						closureNames,
						{ ...peers, ...versions, ...extra },
						withTypes,
						false,
						Object.keys(compilerOptions).length > 0 ? compilerOptions : undefined,
					);
				});
			}
		}
		if (selected.some((pkg) => pkg.name === "@rolebook/client")) {
			const clientOnly = files.filter((file) => file.name.includes("rolebook-client"));
			jobs.push(async (report) => {
				await installAndCheck(
					report,
					"client-without-sharing",
					closureNames.filter((name) => name !== "@rolebook/sharing"),
					peers,
					clientOnly,
					true,
					undefined,
					"Cannot find module '@rolebook/sharing'",
				);
			});
		}
		if (selected.some((pkg) => pkg.name === "@rolebook/better-auth")) {
			// The SQL backends (and teams) are optional peers of @rolebook/better-auth: an application
			// installs one backend, and the root entry's declarations must resolve without the other.
			for (const dialect of ["postgres", "sqlite"] as const) {
				const absent = [
					dialect === "postgres" ? "@rolebook/sharing-sqlite" : "@rolebook/sharing-postgres",
					"@rolebook/teams",
				];
				const label = `better-auth-${dialect}-only`;
				const names = [`${label}.ts`, `better-auth-${dialect}-entry.ts`];
				jobs.push(async (report) => {
					await installAndCheck(
						report,
						label,
						closureNames.filter((pkg) => !absent.includes(pkg)),
						{
							...peers,
							"better-auth": matrix.externalPeers["better-auth"] ?? "",
							// Better Auth 1.7.14's own declarations import `bun:sqlite` types, so every Better
							// Auth consumer needs bun-types, as in the peer groups above.
							"bun-types": matrix.externalPeers["bun-types"] ?? "",
						},
						names.map((name) => ({
							name,
							contents: readFileSync(join(fixtureRoot, name), "utf8"),
							profile: "server" as const,
							json: false,
						})),
						false,
						{ types: ["node", "bun-types"] },
					);
					for (const pkg of absent)
						if (existsSync(join(directory, label, "node_modules", ...pkg.split("/"))))
							report.push(`${label}: ${pkg} was installed; the consumer must not have it`);
				});
			}
		}
		const entryFixtures = (entries: readonly EntryRef[]): CheckFile[] =>
			entries.flatMap(([name, subpath]) => {
				const pkg = byName.get(name);
				const fixture = matrix.exports[name]?.[subpath];
				if (!pkg || !fixture) throw new Error(`${name} ${subpath} has no fixture mapping`);
				return consumerFixtures(
					[pkg],
					{ ...matrix, exports: { [name]: { [subpath]: fixture } } },
					fixtureRoot,
				);
			});
		for (const recipe of applicableRecipes(names)) {
			const unpacked = recipe.packages.filter((name) => !tarballOf.has(name));
			if (unpacked.length > 0) {
				failures.push(`${recipe.label}: ${unpacked.join(", ")} was not packed`);
				continue;
			}
			const direct = new Set(recipe.packages);
			const overrides = Object.fromEntries(
				packed
					.filter((pkg) => !direct.has(pkg.name))
					.map((pkg) => [pkg.name, `file:${pkg.tarball}`]),
			);
			const sets = peerVersionSets(recipe.externals, matrix);
			for (const { suffix, versions } of recipe.pinsOnly ? sets.slice(0, 1) : sets) {
				jobs.push(async (report) => {
					const label = `${recipe.label}${suffix}`;
					const { consumer, output } = await install(
						label,
						recipe.packages,
						{ "@types/node": matrix.typesNode, ...versions },
						"normal",
						overrides,
					);
					report.push(...peerWarningFailures(label, output));
					const listed = await spawn("npm", ["ls", "--all"], consumer);
					exitCodes[`${label}:npm-ls`] = listed.exitCode;
					if (listed.exitCode !== 0)
						report.push(`${label}: npm ls --all failed\n${listed.stdout}\n${listed.stderr}`);
					const hidden = join(consumer, "node_modules/.package-lock.json");
					if (!existsSync(hidden)) report.push(`${label}: npm wrote no hidden lockfile`);
					else {
						const tree =
							readJson<{ packages?: Record<string, InstalledNode> }>(hidden).packages ?? {};
						report.push(
							...recipeTreeFailures(label, tree, {
								required: recipe.packages,
								absent: recipe.absent,
								versions,
							}),
						);
					}
					await check(
						report,
						label,
						consumer,
						[
							...entryFixtures(recipe.entries),
							...recipe.fixtures.map((name) => ({
								name,
								contents: readFileSync(join(fixtureRoot, name), "utf8"),
								profile: "server" as const,
								json: false,
							})),
						],
						false,
						recipe.compilerOptions,
					);
					if (recipe.control)
						await check(
							report,
							`${label}-control`,
							consumer,
							entryFixtures(recipe.control.entries),
							true,
							recipe.compilerOptions,
							recipe.control.text,
						);
				});
			}
			if (recipe.refused) {
				const { peer, version } = recipe.refused;
				const label = `${recipe.label}-${version}-refused`;
				jobs.push(async (report) => {
					let refusal: string | undefined;
					try {
						const dependencies = { "@types/node": matrix.typesNode, [peer]: version };
						await install(label, recipe.packages, dependencies, "normal", overrides);
					} catch (error) {
						refusal = String(error);
					}
					exitCodes[`${label}:npm-install`] = refusal === undefined ? 0 : 1;
					report.push(...refusedInstallFailures(label, peer, refusal));
				});
			}
		}
		failures.push(...(await runJobs(jobs)));
		if (failures.length > 0) throw new Error(failures.join("\n"));
		const result: PackageConsumerResult = {
			schemaVersion: 1,
			ok: true,
			skipped: false,
			commit: await toolVersion("git", ["-C", root, "rev-parse", "HEAD"]),
			tools: {
				npm: await toolVersion("npm", ["--version"]),
				bun: await toolVersion(process.execPath, ["--version"]),
				tsc: await toolVersion(join(toolsRoot, "node_modules/.bin/tsc"), ["--version"]),
				publint: await toolVersion(join(toolsRoot, "node_modules/.bin/publint"), ["--version"]),
				attw: await toolVersion(join(toolsRoot, "node_modules/.bin/attw"), ["--version"]),
			},
			packages: packed.map(({ name, version, sha256 }) => ({ name, version, sha256 })),
			matrix: files.map((file) => file.name),
			exitCodes,
			failures: [],
		};
		if (options.resultPath)
			writeFileSync(options.resultPath, `${JSON.stringify(result, null, 2)}\n`);
		console.log(
			`package consumers: ${packed.length} tarballs typechecked. Runtime execution was not run.`,
		);
		return result;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (!failures.includes(message)) failures.push(message);
		const result: PackageConsumerResult = {
			schemaVersion: 1,
			ok: false,
			skipped,
			commit: "",
			tools: {},
			packages: packed.map(({ name, version, sha256 }) => ({ name, version, sha256 })),
			matrix: [],
			exitCodes,
			failures,
		};
		if (options.resultPath)
			writeFileSync(options.resultPath, `${JSON.stringify(result, null, 2)}\n`);
		return result;
	} finally {
		const failed = failures.length > 0;
		if (!options.keep || !failed) rmSync(directory, { recursive: true, force: true });
	}
}

function optionalResult(resultPath: string | undefined): { resultPath?: string } {
	return resultPath === undefined ? {} : { resultPath };
}

export function dependencyRangeFailures(
	packages: readonly PackageInfo[],
	selected: readonly PackageInfo[] = packages,
): string[] {
	const versions = new Map(packages.map((pkg) => [pkg.name, pkg.manifest.version ?? ""]));
	const failures: string[] = [];
	for (const pkg of selected) {
		const declared = {
			...pkg.manifest.dependencies,
			...pkg.manifest.optionalDependencies,
		};
		for (const [dep, range] of Object.entries(declared)) {
			if (range.startsWith("workspace:") || range.startsWith("file:")) continue;
			const version = versions.get(dep);
			if (!version || satisfies(version, range, { includePrerelease: true })) continue;
			failures.push(`${pkg.name} dependency ${dep} ${range} excludes ${version}`);
		}
	}
	return failures;
}

export function peerRangeFailures(
	packages: readonly PackageInfo[],
	externalPeers: Readonly<Record<string, string>>,
	externalPeerVariants: PeerVariants = {},
): string[] {
	const versions = new Map(packages.map((pkg) => [pkg.name, pkg.manifest.version ?? ""]));
	const failures: string[] = [];
	for (const pkg of packages) {
		for (const [dep, range] of Object.entries(pkg.manifest.peerDependencies ?? {})) {
			if (range.startsWith("workspace:") || range.startsWith("file:")) continue;
			const local = versions.get(dep);
			const checked =
				local === undefined ? [externalPeers[dep], ...(externalPeerVariants[dep] ?? [])] : [local];
			for (const version of checked) {
				if (!version || satisfies(version, range, { includePrerelease: true })) continue;
				failures.push(`${pkg.name} peer ${dep} ${range} excludes ${version}`);
			}
		}
	}
	return failures;
}

export function selectionMode(argv: readonly string[]): {
	mode: Parameters<typeof verifyPackageConsumers>[0]["mode"];
	keep: boolean;
	resultPath?: string;
} {
	const packages: string[] = [];
	let all = false;
	let selection: string | undefined;
	let keep = false;
	let resultPath: string | undefined;
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === "--all") all = true;
		else if (arg === "--keep") keep = true;
		else if (arg === "--package") {
			const name = argv[index + 1];
			if (!name) throw new Error("--package requires a workspace package name");
			packages.push(name);
			index += 1;
		} else if (arg === "--selection-file") {
			const path = argv[index + 1];
			if (!path) throw new Error("--selection-file requires a path");
			selection = path;
			index += 1;
		} else if (arg === "--result") {
			resultPath = argv[index + 1];
			index += 1;
		} else throw new Error(`Unknown argument ${arg}`);
	}
	const modes = [all, packages.length > 0, selection !== undefined].filter(Boolean).length;
	if (modes !== 1) throw new Error("Choose exactly one of --all, --package, or --selection-file.");
	if (all) return { mode: { kind: "all" }, keep, ...optionalResult(resultPath) };
	if (packages.length > 0)
		return { mode: { kind: "packages", names: packages }, keep, ...optionalResult(resultPath) };
	const directories = JSON.parse(readFileSync(selection ?? "", "utf8")) as unknown;
	if (!Array.isArray(directories) || directories.some((item) => typeof item !== "string")) {
		throw new Error("--selection-file must be a JSON array of workspace directories");
	}
	return {
		mode: { kind: "selection", directories },
		keep,
		...optionalResult(resultPath),
	};
}
