import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { booleanFlag, noPositionals, parseArgs, stringFlag, usage } from "../args.js";
import { CliError, type CliIo, EXIT } from "../io.js";
import { emit } from "../output.js";
import {
	CORE_PACKAGE,
	everyDeclaredDependency,
	everyDeclaredRange,
	type Framework,
	installedManifest,
	type Manifest,
	SCOPED_PACKAGES,
	readManifest,
	satisfiesCaret,
} from "../project.js";
import {
	individualMarker,
	type Mode,
	PACKAGE_RANGES,
	type RecipeChoices,
	recipeFiles,
	recipePackages,
	SHARING_1_RANGE,
	SHARING_2_FLOORS,
	SHARING_2_ONLY_PEERS,
	SQLITE_2_FLOORS,
	SQLITE_PACKAGE_RANGES,
	START_RANGE,
	START_SERVER_RANGE,
} from "../recipes.js";
import { safeText } from "../safe.js";
import {
	AUTH_PROVIDERS,
	type AuthProvider,
	DATABASES,
	type Database,
	detectStack,
	displayCommand,
	FRAMEWORKS,
	type InstallCommand,
	installCommands,
	PACKAGE_MANAGERS,
	type PackageManager,
	type Source,
	type StackDetection,
} from "../stack.js";

export const INIT_HELP = `Usage: rolebook init [options]
       npx @rolebook/cli init [options]   (before @rolebook/cli is installed; never npx rolebook)

Plans a Rolebook setup for an existing project, shows the plan, then writes the starter files.
It never overwrites a file: a file that already exists is left as it is and reported. It changes
package.json only through your package manager, and only with --install or when you say yes at
the prompt. Running it again is safe: it skips what is already there.

First choice, --mode:
  core      @rolebook/core alone: a policy and its route middleware or authorizer
  sharing   Resource sharing over your database and sign-in provider

Writes, under src/authz/ (or lib/authz/ when there is no src/ directory):
  core      policy.ts, and middleware.ts (Hono, Express, Fastify), authorizer.ts (Next.js, Node)
            or both (TanStack Start)
  sharing   policy.ts, resources.ts, the server-only storage, identity and Sharing wiring,
            migrate.ts, and the route handlers under app/api/ for Next.js, or under
            src/routes/api/ (or app/routes/api/) for TanStack Start

Options:
  --dir <path>              The project directory. Default: the current directory
  --mode <mode>             core or sharing. Default: sharing when a sharing option is given,
                            a question at a terminal, otherwise core
  --framework <name>        next, tanstack-start, hono, express, fastify or node. Default: detected
  --db <name>               postgres or sqlite (sharing). Default: detected from the driver
  --auth <name>             better-auth, clerk, workos or custom (sharing). Default: detected
  --accounts individual     Use individual accounts with PostgreSQL and Clerk or Better Auth
  --react, --no-react       Add the React provider and client packages (sharing). Default: detected
  --adapter-tests           Add @rolebook/sharing-testkit for storage adapter contract tests
  --package-manager <name>  bun, pnpm, npm or yarn. Default: detected from packageManager and lockfiles
  --install, --no-install   Run the install commands, or only show them. Default: ask at a terminal,
                            otherwise only show them
  --yes                     Ask nothing: take the plan as shown. A choice that cannot be detected
                            is then an error naming the option to pass
  --dry-run                 Show the plan, and write and install nothing
  --json                    Print the plan and the result as JSON; asks nothing`;

/** Every flag that only means something for resource sharing. */
const SHARING_FLAGS = ["db", "auth", "accounts", "react", "no-react", "adapter-tests"] as const;

export type FileStatus = "created" | "exists" | "would-create";

function refuse(message: string): CliError {
	return new CliError("UNSAFE_PATH", message);
}

/**
 * The authz directory inside the real project root, created one level at a time. Every level must
 * be a real directory: a symbolic link, or a file where a directory belongs, is refused, so nothing
 * is written outside the project while a project-relative path is reported. The entry names are
 * the ones asked for, so a case-insensitive file system that holds `Src/` serves `src/` as usual.
 *
 * These checks, and the later create, work by path: Node has no openat(). A directory that another
 * process swaps for a symbolic link between the check and the create would be followed. init runs
 * in your own project; it does not defend against a concurrent attacker on the same file system.
 */
export async function containedDirectory(
	root: string,
	parts: readonly string[],
	create: boolean,
): Promise<string | undefined> {
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		let info;
		try {
			info = await lstat(current);
		} catch {
			if (!create) return undefined;
			try {
				await mkdir(current);
			} catch {
				throw new CliError("WRITE_FAILED", `Could not create ${relative(root, current)}`);
			}
			info = await lstat(current);
		}
		if (info.isSymbolicLink()) {
			throw refuse(
				`${relative(root, current)} is a symbolic link; init writes only into real directories of the project`,
			);
		}
		if (!info.isDirectory()) {
			throw refuse(`${relative(root, current)} exists and is not a directory`);
		}
	}
	return current;
}

/** The file-system calls createExclusive makes that a test may replace. */
export interface WriteOps {
	readonly link: (from: string, to: string) => Promise<void>;
	readonly temporaryName: () => string;
}

const DEFAULT_OPS: WriteOps = { link, temporaryName: () => randomBytes(6).toString("hex") };

/** File systems without hard links (exFAT, FAT, some network mounts) answer link() with these. */
const NO_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP"]);

/** Creates `path` exclusively, records it as ours the moment it exists, then writes and flushes it. */
async function writeExclusive(path: string, contents: string, owned: string[]): Promise<void> {
	const handle = await open(path, "wx");
	owned.push(path);
	try {
		await handle.writeFile(contents, "utf8");
		await handle.sync();
	} finally {
		await handle.close();
	}
}

/**
 * Creates the file only when nothing is at that path, never following or replacing anything: the
 * contents go to a new temporary file in the same directory, are flushed to disk, and are then
 * hard-linked to the final name, which fails when any entry, even a dangling link, is there. Where
 * the file system has no hard links, the final name is created exclusively instead. Only files this
 * call created are ever removed: the temporary file always, and on failure anything it wrote.
 */
export async function createExclusive(
	path: string,
	contents: string,
	ops: WriteOps = DEFAULT_OPS,
): Promise<"created" | "exists"> {
	const temporary = join(dirname(path), `.${basename(path)}.${ops.temporaryName()}.tmp`);
	const owned: string[] = [];
	let result: "created" | "exists" | undefined;
	try {
		await writeExclusive(temporary, contents, owned);
		try {
			await ops.link(temporary, path);
			result = "created";
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code ?? "";
			if (code === "EEXIST") result = "exists";
			else if (!NO_LINKS.has(code)) throw error;
		}
		if (result === undefined) {
			// No hard links on this file system: create the final name exclusively.
			try {
				await writeExclusive(path, contents, owned);
				result = "created";
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				result = "exists";
			}
		}
	} catch {
		// Clean-up is best effort: a failure here must not hide the write failure.
		await Promise.allSettled(owned.map((file) => rm(file, { force: true })));
		throw new CliError("WRITE_FAILED", `Could not create ${basename(path)}`);
	}
	await Promise.allSettled([rm(temporary, { force: true })]);
	return result;
}

type Ask = (question: string) => Promise<string | undefined>;

/** A decided value and where it came from. */
export interface Choice<T> {
	readonly value: T;
	readonly source: Source;
	readonly evidence?: readonly string[];
}

const list = (values: readonly string[]) =>
	values.length === 1
		? (values[0] as string)
		: `${values.slice(0, -1).join(", ")} or ${values.at(-1)}`;

function oneOf<T extends string>(
	args: ReturnType<typeof parseArgs>,
	name: string,
	allowed: readonly T[],
): T | undefined {
	const value = stringFlag(args, name);
	if (value === undefined) return undefined;
	if (!allowed.includes(value as T)) throw usage(`--${name} must be ${list(allowed)}`);
	return value as T;
}

/** Asks until the answer is one of the choices; Enter takes the default. */
async function choose<T extends string>(
	ask: Ask,
	question: string,
	choices: readonly T[],
	fallback?: T,
): Promise<T> {
	const hint = `(${choices.join(", ")})${fallback === undefined ? "" : ` [${fallback}]`}`;
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const answer = await ask(`${question} ${hint}: `);
		if (answer === undefined) break;
		const value = answer.trim().toLowerCase();
		if (value === "" && fallback !== undefined) return fallback;
		const match = choices.find((choice) => choice === value);
		if (match !== undefined) return match;
	}
	throw usage(`No answer for: ${question}`);
}

/** Yes or no; Enter takes the default and the end of input is no. */
async function confirm(ask: Ask, question: string, fallback: boolean): Promise<boolean> {
	const answer = await ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `);
	if (answer === undefined) return false;
	const value = answer.trim().toLowerCase();
	return value === "" ? fallback : value === "y" || value === "yes";
}

function manifestAt(directory: string): Manifest | undefined {
	try {
		const value: unknown = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Manifest)
			: undefined;
	} catch {
		return undefined;
	}
}

export interface InitChoices {
	readonly mode: Choice<Mode>;
	readonly framework: Choice<Framework>;
	readonly packageManager: Choice<PackageManager>;
	readonly db?: Choice<Database>;
	readonly auth?: Choice<AuthProvider>;
	readonly accounts?: Choice<"individual">;
	readonly react?: Choice<boolean>;
	readonly adapterTests: boolean;
	readonly notes: readonly string[];
}

function databaseMissing(detection: StackDetection): string {
	const { candidates, evidence, orms } = detection.database;
	if (candidates.length > 1)
		return `Found drivers for PostgreSQL and SQLite (${evidence.join(", ")}): choose --db postgres or --db sqlite`;
	if (orms.length > 0)
		return `Found ${orms.join(", ")}, which works with PostgreSQL and SQLite, so the database is not guessed: choose --db postgres or --db sqlite`;
	return "No database driver found: choose --db postgres or --db sqlite";
}

function authMissing(detection: StackDetection): string {
	const { candidates, evidence } = detection.auth;
	const options = `choose --auth ${list(AUTH_PROVIDERS)}`;
	return candidates.length > 1
		? `Found more than one sign-in provider (${evidence.join(", ")}): ${options}`
		: `No sign-in provider found: ${options}`;
}

/**
 * Every choice the plan rests on: a flag, else what the project shows, else a question when a person
 * is at a terminal, else the default. A choice with no safe default (the database, the sign-in
 * provider) is never guessed: without a flag, a detection or an answer it is an error.
 */
async function decide(
	args: ReturnType<typeof parseArgs>,
	detection: StackDetection,
	ask: Ask | undefined,
	install: boolean,
): Promise<InitChoices> {
	const notes: string[] = [];
	// Every value is checked first, so a misspelt flag is reported before anything else.
	const modeFlag = oneOf(args, "mode", ["core", "sharing"] as const);
	const frameworkFlag = oneOf(args, "framework", FRAMEWORKS);
	const managerFlag = oneOf(args, "package-manager", PACKAGE_MANAGERS);
	const dbFlag = oneOf(args, "db", DATABASES);
	const accounts = oneOf(args, "accounts", ["individual"] as const);
	const authFlag = oneOf(args, "auth", AUTH_PROVIDERS);
	const sharingFlags = SHARING_FLAGS.filter((flag) => Object.hasOwn(args.flags, flag));
	if (modeFlag === "core" && sharingFlags.length > 0)
		throw usage(`--${sharingFlags[0]} is a resource sharing option: use --mode sharing`);
	let mode: Choice<Mode>;
	if (modeFlag !== undefined) mode = { value: modeFlag, source: "flag" };
	else if (sharingFlags.length > 0) mode = { value: "sharing", source: "flag" };
	else if (ask !== undefined)
		mode = {
			value: await choose(
				ask,
				"Set up Core only, or Core with resource sharing?",
				["core", "sharing"] as const,
				"core",
			),
			source: "prompt",
		};
	else mode = { value: "core", source: "default" };

	const framework: Choice<Framework> =
		frameworkFlag === undefined
			? { value: detection.framework, source: "detected" }
			: { value: frameworkFlag, source: "flag" };

	const found = detection.packageManager;
	let packageManager: Choice<PackageManager>;
	if (managerFlag !== undefined) packageManager = { value: managerFlag, source: "flag" };
	else if (found.name !== undefined)
		packageManager = { value: found.name, source: "detected", evidence: found.evidence };
	else if (found.ambiguous) {
		const conflict = `Found ${found.evidence.join(" and ")}`;
		if (ask !== undefined)
			packageManager = {
				value: await choose(ask, `${conflict}. Which package manager?`, found.candidates),
				source: "prompt",
			};
		else if (install)
			throw usage(`${conflict}: choose --package-manager ${list(found.candidates)}`);
		else {
			packageManager = { value: found.candidates[0] as PackageManager, source: "default" };
			notes.push(
				`${conflict}; the commands use ${packageManager.value}. Pass --package-manager to choose.`,
			);
		}
	} else packageManager = { value: "npm", source: "default" };

	if (mode.value === "core") return { mode, framework, packageManager, adapterTests: false, notes };

	let db: Choice<Database>;
	if (dbFlag !== undefined) db = { value: dbFlag, source: "flag" };
	else if (detection.database.value !== undefined)
		db = {
			value: detection.database.value,
			source: "detected",
			evidence: detection.database.evidence,
		};
	else if (ask !== undefined) {
		const why = databaseMissing(detection).split(":")[0] as string;
		db = { value: await choose(ask, `${why}. Which database?`, DATABASES), source: "prompt" };
	} else throw usage(databaseMissing(detection));

	let auth: Choice<AuthProvider>;
	if (authFlag !== undefined) auth = { value: authFlag, source: "flag" };
	else if (detection.auth.value !== undefined)
		auth = { value: detection.auth.value, source: "detected", evidence: detection.auth.evidence };
	else if (ask !== undefined) {
		const why = authMissing(detection).split(":")[0] as string;
		auth = { value: await choose(ask, `${why}. Which sign-in?`, AUTH_PROVIDERS), source: "prompt" };
	} else throw usage(authMissing(detection));

	let react: Choice<boolean>;
	if (booleanFlag(args, "react")) react = { value: true, source: "flag" };
	else if (booleanFlag(args, "no-react")) react = { value: false, source: "flag" };
	else react = { value: detection.react, source: detection.react ? "detected" : "default" };

	if (accounts) {
		if (db.value !== "postgres" || (auth.value !== "better-auth" && auth.value !== "clerk"))
			throw usage(
				"--accounts individual requires --db postgres and --auth clerk or --auth better-auth",
			);
		notes.push(
			"Individual accounts share one tenant per provider and namespace. Only provisioned accounts are eligible.",
		);
	} else if (auth.value === "better-auth") {
		notes.push(
			"Better Auth: Rolebook needs its organization plugin, server-side sessions and Better Auth's own database connection (a pg Pool on PostgreSQL, a bun:sqlite Database on SQLite). ORM adapters such as Prisma and Drizzle are refused at startup.",
		);
		if (detection.database.orms.length > 0)
			notes.push(
				`Found ${detection.database.orms.join(", ")}: give Better Auth the database connection itself, not an ORM adapter, or Rolebook refuses to start.`,
			);
		if (db.value === "sqlite" && packageManager.value !== "bun")
			notes.push(
				"Better Auth on SQLite runs on Bun: Rolebook checks Better Auth's bun:sqlite Database and opens its own connections to the same file.",
			);
	} else if (auth.value === "clerk" || auth.value === "workos") {
		const name = auth.value === "clerk" ? "Clerk" : "WorkOS";
		if (db.value === "sqlite" && packageManager.value !== "bun")
			throw usage(
				`${name} on SQLite requires the Bun worker for checked listing. Use --package-manager bun and run the application on Bun, or choose --db postgres on Node.`,
			);
		notes.push(
			`${name}: Sharing reads users and memberships from a local projection that verified webhooks keep current, so revocation lags by the webhook delivery time. Roles map explicitly in identity.ts; membership alone grants nothing.`,
		);
	}
	if (auth.value === "custom")
		notes.push(
			"custom: getContext and the identity source start closed. Every Sharing request is refused until you fill them in.",
		);
	if (react.value && framework.value === "next")
		notes.push(
			'React: rolebook-provider.tsx is a "use client" component. It imports no database driver, server SDK or secret; keep it that way.',
		);
	if (framework.value === "tanstack-start") {
		if (react.value)
			notes.push(
				"React: rolebook-provider.tsx is browser code. It imports no database driver, server SDK or secret; keep it that way.",
			);
		if (db.value === "sqlite" && (packageManager.value === "bun" || auth.value === "better-auth"))
			notes.push(
				"TanStack Start with bun:sqlite: run both the development server and the built app on Bun (for example bun --bun vite dev). The vite command otherwise starts on Node, which has no bun:sqlite.",
			);
	}
	return {
		mode,
		framework,
		packageManager,
		db,
		auth,
		...(accounts ? { accounts: { value: accounts, source: "flag" as const } } : {}),
		react,
		adapterTests: booleanFlag(args, "adapter-tests"),
		notes,
	};
}

export type PackageStatus = "add" | "declared" | "not-installed";

export interface PlannedPackage {
	readonly name: string;
	readonly range: string;
	readonly status: PackageStatus;
}

export type InstallStatus = "not-needed" | "skipped" | "would-run" | "declined" | "ran" | "failed";

async function planPackages(
	root: string,
	manifest: Manifest,
	names: readonly string[],
	ranges: Readonly<Record<string, string>>,
): Promise<PlannedPackage[]> {
	// A package declared in any dependency section (an optional or peer one included) is the
	// project's own declaration: it is reported as declared, never planned as a new install.
	const declared = everyDeclaredDependency(manifest);
	return Promise.all(
		names.map(async (name) => {
			const range = ranges[name] as string;
			if (!Object.hasOwn(declared, name)) return { name, range, status: "add" as const };
			const installed = (await installedManifest(root, name)) !== undefined;
			return {
				name,
				range: declared[name] as string,
				status: installed ? ("declared" as const) : ("not-installed" as const),
			};
		}),
	);
}

async function versionCandidates(root: string, name: string, ranges: readonly string[]) {
	const installed = (await installedManifest(root, name))?.manifest.version;
	const { default: semver } = await import("semver");
	const lowest = (range: string) => {
		const match = /^[\^~=]?v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(
			range.trim(),
		)?.[1];
		return match === undefined ? undefined : (semver.valid(match) ?? undefined);
	};
	// A stale installation must not override a declared pin that excludes it: the next install
	// replaces it. The installed version is always checked. The lowest version of each range is
	// checked too, unless a single declaration admits the installed version or cannot be compared
	// with it (a workspace, file or tag reference).
	let installedDecides = false;
	if (installed !== undefined && ranges.length === 1) {
		const range = packageSelector(semver, ranges[0] as string);
		installedDecides =
			range === undefined || (range !== null && semver.satisfies(installed, range));
	}
	const candidates: readonly (readonly [label: string, version: string | undefined])[] = [
		...(installed === undefined ? [] : [[installed, installed] as const]),
		...(installedDecides ? [] : ranges.map((range) => [range, lowest(range)] as const)),
	];
	return candidates;
}

/**
 * Every `@rolebook/*` package the project declares, in any dependency section and whatever the
 * recipe, that once had a Sharing 1.x peer (`SHARING_2_FLOORS`) and may be a release before its first one
 * whose Sharing peer accepts Sharing 2. The installed version decides when the declared range admits
 * it. Otherwise the lowest version that range allows is checked too. A package declared in more than
 * one section is held to every declaration (a package manager may resolve any of them: npm lets
 * `optionalDependencies` override `dependencies`): the installed version and the lowest version of
 * each range must all accept Sharing 2. A range this cannot read (`*`, a union, a tag)
 * counts as such a release. Each is named as `name@version-or-range` (the first that may not
 * accept Sharing 2), in name order.
 */
async function sharing1Pins(root: string, manifest: Manifest): Promise<readonly string[]> {
	const pins: string[] = [];
	const declared = everyDeclaredRange(manifest);
	for (const name of Object.keys(declared).sort()) {
		if (!Object.hasOwn(SHARING_2_FLOORS, name)) continue;
		const floor = SHARING_2_FLOORS[name] as string;
		const accepts = (version: string | undefined) =>
			version !== undefined &&
			(satisfiesCaret(version, floor) === true ||
				Number(version.split(".")[0]) > Number(floor.slice(1).split(".")[0]));
		const candidates = await versionCandidates(root, name, declared[name] as readonly string[]);
		const pin = candidates.find(([, version]) => !accepts(version));
		if (pin !== undefined) pins.push(`${name}@${pin[0]}`);
	}
	return pins;
}

/**
 * Refuses a plan in which a declared package that only works with Sharing 2.x (`companions`) would
 * meet an older Sharing: one the project declares, or one that another package holds back.
 */
async function checkSharing2Companions(
	root: string,
	manifest: Manifest,
	companions: readonly string[],
	pins: readonly string[],
	required: string,
) {
	const sharing = "@rolebook/sharing";
	const needs = `${companions.join(", ")} in package.json ${companions.length === 1 ? "requires" : "require"} ${sharing} ${required}.`;
	const ranges = everyDeclaredRange(manifest)[sharing] ?? [];
	const candidates = ranges.length > 0 ? await versionCandidates(root, sharing, ranges) : [];
	const incompatible = candidates.find(
		([, version]) => version === undefined || satisfiesCaret(version, required) !== true,
	);
	if (incompatible)
		throw new CliError(
			"INCOMPATIBLE_SHARING_PEERS",
			`${needs} Update ${sharing}@${incompatible[0]} to a version matching ${required} before running init.`,
		);
	if (pins.length > 0)
		throw new CliError(
			"INCOMPATIBLE_SHARING_PEERS",
			`${needs} Update ${pins.join(", ")} to support Sharing 2 before running init.`,
		);
}

// The PostgreSQL adapter's Sharing 1.x floor is above the last 1.x release in the
// release plan. Never invent a 1.2.x install to work around an older companion.
async function checkPostgresPeers(
	root: string,
	manifest: Manifest,
	pins: readonly string[],
	adapterRange: string,
	peer: string,
) {
	const postgres = "@rolebook/sharing-postgres";
	const sharing = "@rolebook/sharing";
	const declared = everyDeclaredRange(manifest);

	let requiresSharing2 = !declared[sharing];
	for (const [name, required] of [
		[postgres, adapterRange],
		[sharing, peer],
	] as const) {
		const ranges = declared[name];
		if (!ranges) continue;
		const candidates = await versionCandidates(root, name, ranges);
		if (name === sharing) {
			requiresSharing2 = candidates.some(([, version]) => version?.startsWith("2."));
		}
		const incompatible = candidates.find(
			([, version]) => version === undefined || satisfiesCaret(version, required) !== true,
		);
		if (incompatible) {
			throw new CliError(
				"INCOMPATIBLE_SHARING_PEERS",
				`Cannot plan PostgreSQL with ${name}@${incompatible[0]}. Update ${name} to a version matching ${required} before running init.`,
			);
		}
	}
	if (requiresSharing2 && pins.length > 0) {
		throw new CliError(
			"INCOMPATIBLE_SHARING_PEERS",
			`${postgres}@${adapterRange} requires ${sharing} ${peer}. Update ${pins.join(", ")} to support Sharing 2 before running init.`,
		);
	}
}

/**
 * Refuses a project whose `name` is too old for the generated TanStack Start files: a declared range
 * that allows no release in `required`, or an older installed copy. Returns a note when neither shows
 * which release will load.
 */
async function checkStartPackage(
	directories: readonly string[],
	manifest: Manifest,
	name: string,
	required: string,
	needs: string,
): Promise<string | undefined> {
	const { default: semver } = await import("semver");
	const refuse = (found: string) =>
		new CliError(
			"INCOMPATIBLE_TANSTACK_START",
			`The TanStack Start files need ${name} ${required}, ${needs}, but found ${found}. Update it, install it and run init again.`,
		);
	const ranges: string[] = [];
	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	] as const) {
		const entries = manifest[section];
		if (entries === undefined) continue;
		if (!entries || typeof entries !== "object" || Array.isArray(entries))
			throw refuse(`invalid ${section} in package.json`);
		if (!Object.hasOwn(entries, name)) continue;
		const spec = entries[name];
		if (typeof spec !== "string") throw refuse(`invalid declaration in ${section}`);
		ranges.push(spec);
	}
	let certain = true;
	for (const spec of ranges) {
		const range = packageSelector(semver, spec);
		if (range === null || (range !== undefined && !allowsStable(semver, range, required)))
			throw refuse(`${name}@${spec}`);
		if (range === undefined || !semver.subset(range, required)) certain = false;
	}
	// A broken nearer package must not be hidden by a valid hoisted version.
	let installed = false;
	for (const from of directories) {
		for (let dir = from; ; dir = dirname(dir)) {
			const folder = join(dir, "node_modules", name);
			try {
				await lstat(folder);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					throw refuse(`unreadable installation at ${folder}`);
				if (dirname(dir) === dir) break;
				continue;
			}
			const version = (await readManifest(join(folder, "package.json")))?.version;
			if (typeof version !== "string" || !semver.valid(version))
				throw refuse(`invalid installation at ${folder}`);
			if (!semver.satisfies(version, required, { includePrerelease: true }))
				throw refuse(`${name}@${version} (installed at ${folder})`);
			installed = true;
			break;
		}
	}
	if (installed) return undefined;
	if (!ranges.length && name === "@tanstack/react-start")
		return `This recipe assumes a TanStack Start app. Install ${name} ${required} before building.`;
	return certain
		? undefined
		: `Check that ${name} resolves to ${required} when it is installed: the declared ${ranges.join(", ")} does not guarantee it.`;
}

/**
 * What the TanStack Start files need from an authz file that already exists, for example one written
 * when the project was set up as Hono: [file, a text that must be in it, only if it has this text].
 */
const START_NEEDS = [
	["middleware.ts", "requireBinding", ""],
	["sharing-route.ts", "sharingHandlers", ""],
	["auth.ts", "tanstackStartCookies", "betterAuth("],
] as const;

const SQLITE_ADAPTER = "@rolebook/sharing-sqlite";
const LIBSQL_CLIENT = "@libsql/client";

type Semver = typeof import("semver");

// A normalized registry range, undefined for a source needing an installed
// version, or null for a malformed selector. npm: aliases have registry targets.
function packageSelector(semver: Semver, spec: string): string | undefined | null {
	let target = spec.trim();
	if (/^npm:/i.test(target)) {
		const alias = /^npm:(?:@[\w.-]+\/)?[\w.-]+(?:@(.*))?$/i.exec(target);
		if (!alias) return null;
		target = alias[1]?.trim() ?? "*";
	} else if (
		/[/\\]/.test(target) ||
		/^[a-z][a-z+.-]*:/i.test(target) ||
		/\.(tgz|tar|tar\.gz)$/i.test(target)
	) {
		// Directory components can contain spaces. File, workspace and hosted
		// references cannot tell us which version the generated imports will see.
		return undefined;
	}
	const range = semver.validRange(target);
	if (range !== null) return range;
	// npm parses versions and ranges loosely, so leading-zero forms like 02.0.1 are malformed ranges, not tags.
	if (semver.validRange(target, true) !== null) return null;
	// npm registry tags must survive encodeURIComponent unchanged.
	return /^[a-z0-9_.!~*'()-]+$/i.test(target) ? undefined : null;
}

// Intersecting intervals can contain only prereleases or no version at all.
// Test the first possible stable release in each normalized alternative.
function allowsStable(semver: Semver, range: string, constraint: string) {
	return range.split("||").some((branch) => {
		const combined = `${branch} ${constraint}`;
		const first = semver.minVersion(combined);
		return (
			first !== null && semver.satisfies(`${first.major}.${first.minor}.${first.patch}`, combined)
		);
	});
}

// Better Auth already used the worker in 1.2. Keep that setup when the project
// selects it. A new install, including an unpinned choice of either major, uses 2.x.
async function usesExistingWorker(from: string, manifest: Manifest): Promise<boolean> {
	const declared = everyDeclaredRange(manifest);
	const { default: semver } = await import("semver");
	const ranges = (declared[SQLITE_ADAPTER] ?? []).map((spec) => packageSelector(semver, spec));
	// A stale installation must not override a declared upgrade to 2.x.
	for (const range of ranges) {
		if (range === null || (range !== undefined && !allowsStable(semver, range, "^1.2.0")))
			return false;
	}
	const installed = (await installedManifest(from, SQLITE_ADAPTER))?.manifest.version;
	if (typeof installed === "string")
		return (
			(ranges.length > 0 || Object.hasOwn(declared, "@rolebook/better-auth")) &&
			semver.satisfies(installed, "^1.2.0")
		);
	return ranges.some((range) => !!range && !allowsStable(semver, range, "^2.0.0"));
}

// Adding a peer can leave an older release installed even when its range permits an upgrade.
async function checkSqlitePackage(
	from: string,
	manifest: Manifest,
	name: string,
	existingWorker: boolean,
	adapterVersion?: string,
	imported = false,
): Promise<{ installed?: string; note?: string }> {
	const required =
		(existingWorker ? SHARING_2_FLOORS[name] : undefined) ??
		(SQLITE_PACKAGE_RANGES[name] as string);
	const adapterRange = existingWorker ? "^1.2.0" : "^2.0.0";
	const adapterLine = existingWorker ? "1.2 or later in 1.x" : "2.x";
	// Companion floors are minimums. Check the actual adapter peer separately.
	const companion = name !== SQLITE_ADAPTER && name !== LIBSQL_CLIENT;
	const accepted = companion ? required.replace(/^\^/, ">=") : required;
	let allowsOldAdapter = false;
	let declared = false;
	const invalid = (problem: string) =>
		new CliError(
			"INCOMPATIBLE_SHARING_SQLITE",
			`Cannot scaffold the SQLite executor. ${problem} Install ${name} ${required} and run init again.`,
		);
	const reason = companion
		? ` The companion must accept @rolebook/sharing-sqlite ${adapterRange}.`
		: name === LIBSQL_CLIENT
			? " The SQLite adapter requires @libsql/client >=0.17.0 <0.18.0 when installed."
			: "";
	const refuse = (found: string, path?: string) =>
		new CliError(
			"INCOMPATIBLE_SHARING_SQLITE",
			`Cannot scaffold the SQLite executor with ${name}@${found}${path ? ` installed at ${path}` : ""}.${reason} Update ${name} to ${required} in package.json, install it, and run init again.`,
		);
	const unread: string[] = [];
	const { default: semver } = await import("semver");
	for (const section of [
		"dependencies",
		"devDependencies",
		"optionalDependencies",
		"peerDependencies",
	] as const) {
		const entries = manifest[section];
		if (entries === undefined) continue;
		if (!entries || typeof entries !== "object" || Array.isArray(entries))
			throw invalid(`${section} in package.json must be an object.`);
		if (!Object.hasOwn(entries, name)) continue;
		declared = true;
		const spec = entries[name];
		if (typeof spec !== "string") throw invalid(`${section} must specify ${name} as a string.`);
		const range = packageSelector(semver, spec);
		if (range === null) throw invalid(`Invalid version range for ${name} in ${section} (${spec}).`);
		if (range === undefined) {
			unread.push(spec);
			continue;
		}
		if (!allowsStable(semver, range, accepted)) throw refuse(spec);
		if (name === SQLITE_ADAPTER && allowsStable(semver, range, "^1.0.0")) allowsOldAdapter = true;
	}
	// A generated import can resolve an undeclared copy. The client also matters
	// as an optional peer when the application uses the Bun recipe.
	if (!declared && companion && !imported) return {};
	for (let dir = from; ; dir = dirname(dir)) {
		const folder = join(dir, "node_modules", name);
		try {
			await lstat(folder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT")
				throw invalid(`Cannot inspect ${folder}.`);
			if (dirname(dir) === dir) break;
			continue;
		}
		const path = join(folder, "package.json");
		const copy = await readManifest(path);
		const installed = copy?.version;
		if (!copy || typeof installed !== "string" || !semver.valid(installed))
			throw invalid(`Cannot read a valid version for ${name} from ${path}.`);
		if (!semver.satisfies(installed, accepted)) throw refuse(installed, folder);
		if (companion) {
			const peer = copy.peerDependencies?.[SQLITE_ADAPTER];
			if (peer !== undefined) {
				const range = typeof peer === "string" ? semver.validRange(peer) : null;
				if (!range || !allowsStable(semver, range, adapterRange))
					throw new CliError(
						"INCOMPATIBLE_SHARING_SQLITE",
						`Cannot scaffold the SQLite executor with ${name}@${installed} installed at ${folder}. Choose a release whose ${SQLITE_ADAPTER} peer accepts stable ${adapterLine} and run init again.`,
					);
				if (adapterVersion && !semver.satisfies(adapterVersion, range))
					throw new CliError(
						"INCOMPATIBLE_SHARING_SQLITE",
						`${name}@${installed} requires ${SQLITE_ADAPTER} ${peer}, but the generated files would load ${SQLITE_ADAPTER}@${adapterVersion}. Install compatible versions and run init again.`,
					);
			} else if (!semver.satisfies(installed, required)) {
				return {
					note: `Check that ${name}@${installed} supports ${SQLITE_ADAPTER} ${adapterLine}. It declares no SQLite peer.`,
				};
			}
		}
		return { installed };
	}
	if (!declared) return {};
	if (name === LIBSQL_CLIENT)
		return {
			note: `Verify that the lockfile resolves ${name} to ${required} before running the SQLite code.`,
		};
	if (name !== SQLITE_ADAPTER)
		return {
			note: `No copy of ${name} is installed. Check that the resolved version matches ${required} or a later release compatible with SQLite ${adapterLine}, and update the lockfile if needed.`,
		};
	if (existingWorker) return {};
	if (allowsOldAdapter && unread.length === 0)
		return {
			note: `The declared ${name} range also allows 1.x. Check that the lockfile resolves to a stable 2.x release before running the generated code.`,
		};
	if (unread.length === 0) return {};
	return {
		note: `${unread.map((spec) => `${name}@${spec}`).join(", ")} in package.json is not a version range init can check, and no copy is installed: the generated SQLite code needs a stable 2.x release of ${name} (${required}). Make sure it resolves to such a release.`,
	};
}

const SOURCE_LABEL: Readonly<Record<Source, string>> = {
	flag: "",
	detected: " (detected)",
	prompt: " (chosen)",
	default: " (default)",
};

function describe<T>(label: string, choice: Choice<T> | undefined, show: (value: T) => string) {
	if (choice === undefined) return [];
	const evidence =
		choice.evidence !== undefined && choice.evidence.length > 0
			? ` (detected from ${choice.evidence.join(", ")})`
			: SOURCE_LABEL[choice.source];
	return [`${label}: ${show(choice.value)}${evidence}`];
}

const FILE_LABEL: Readonly<Record<FileStatus, string>> = {
	created: "created",
	exists: "exists, left unchanged",
	"would-create": "would create",
};

/** What runs a scaffolded TypeScript file once, for the migration step. */
function scriptRunner(choices: InitChoices): "bun" | "npx tsx" {
	const bunOnly = choices.auth?.value === "better-auth" && choices.db?.value === "sqlite";
	return bunOnly || choices.packageManager.value === "bun" ? "bun" : "npx tsx";
}

/**
 * tsx compiles a .ts file as CommonJS unless its package.json says "type": "module". The generated
 * migration uses top-level await and the Rolebook packages export no CommonJS, so it cannot run then.
 */
function needsModuleType(choices: InitChoices, manifest: Manifest): boolean {
	return (
		choices.mode.value === "sharing" &&
		scriptRunner(choices) === "npx tsx" &&
		manifest.type !== "module"
	);
}

function sharingSteps(
	choices: InitChoices,
	authz: string,
	files: readonly { readonly path: string; readonly contents: string }[],
	moduleType: boolean,
	startRoutes: string | undefined,
): string[] {
	const steps: string[] = [];
	const at = (name: string) => posix.join(authz, name);
	const secrets = [
		...new Set(
			files.flatMap((file) =>
				[...file.contents.matchAll(/requiredEnv\("(\w+)"\)/g)].map((m) => m[1]),
			),
		),
	];
	steps.push(`Set these server ${startRoutes ? "settings" : "secrets"}: ${secrets.join(", ")}`);
	const auth = choices.auth?.value;
	// Next.js and TanStack Start recipes write the route files; the others say how to mount them.
	const routed = choices.framework.value === "next" || startRoutes !== undefined;
	if (choices.accounts) {
		steps.push(
			"Choose a stable ROLEBOOK_ACCOUNT_NAMESPACE for this sign-in deployment. Create public.rolebook_account and public.project with tenant_id set to accounts.tenantId. Provision and revoke users through accounts.lifecycle in trusted application code.",
		);
		if (auth === "better-auth")
			steps.push(
				`Add the generated accountSession plugin to your existing Better Auth instance and re-export it from ${at("auth.ts")}, or configure the generated instance and migrate its database sessions separately.`,
			);
		else
			steps.push(
				"Set CLERK_AUTHORIZED_PARTIES to comma-separated HTTP(S) origins without paths or trailing slashes.",
			);
	} else if (auth === "clerk" || auth === "workos") {
		const name = auth === "clerk" ? "Clerk" : "WorkOS";
		steps.push(
			routed
				? `Point the ${name} webhook for user and organization membership events at /api/webhooks/${auth}`
				: `Serve handleIdentityWebhook from ${at("identity.ts")} on a webhook route for ${name} user and organization membership events`,
		);
	}
	if (auth === "custom")
		steps.push(
			`Fill in ${startRoutes ? "verifiedSession (after migrating any kept context file)" : "getContext"} in ${at("context.ts")} and identitySource in ${at("sharing-options.ts")} from your sign-in system`,
		);
	if (auth === "better-auth" && !routed)
		steps.push(
			'Mount Better Auth at /api/auth/*: with Hono, app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw)); with Express or Fastify, toNodeHandler(auth) from better-auth/node',
		);
	if ((choices.accounts || auth !== "better-auth") && !routed)
		steps.push(
			choices.framework.value === "hono"
				? `Mount sharingRoute from ${at("sharing-route.ts")}: app.all("/api/sharing/*", sharingRoute)`
				: `Mount serveSharing from ${at("sharing-route.ts")} at /api/sharing, as its comment shows`,
		);
	if (startRoutes !== undefined)
		steps.push(
			`Start the development server or run a build once: TanStack Router adds the files in ${startRoutes}/api to its route tree, and they type-check only after that`,
		);
	if (choices.react?.value === true)
		steps.push(
			auth === "better-auth" && !choices.accounts
				? `Wrap the pages that share in RolebookProvider from ${at("rolebook-provider.tsx")}`
				: `Wrap the pages that share in RolebookProvider from ${at("rolebook-provider.tsx")}, passing the scope from the same verified session`,
		);
	steps.push(
		`Create your resource tables, then apply the Rolebook migrations as their own deploy step: ${scriptRunner(choices)} ${at("migrate.ts")} (add --print to review the SQL first${moduleType ? '; it fails until package.json has "type": "module"' : ""})`,
	);
	if (choices.adapterTests)
		steps.push(
			"Scaffold a storage adapter contract test: npx --no rolebook sharing add <resource>",
		);
	return steps;
}

/**
 * Match the default Start route conventions without loading the project's router config. Follow
 * only directories that can contain this URL, never symlinks. A route group or pathless layout
 * adds no URL segment, and a trailing underscore changes nesting only.
 */
async function existingStartRoute(
	directory: string,
	target: string,
	parents: readonly string[] = [],
): Promise<string | undefined> {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const { name } = entry;
		if (name.startsWith("-") || name.startsWith(".")) continue;
		const folder = entry.isDirectory();
		if (!folder && !/\.[jt]sx?$/.test(name)) continue;
		// Tokens can span directories, as in api/sharing/$/index/route.ts.
		const stem = folder ? name : name.slice(0, name.lastIndexOf("."));
		const segments = [...parents, ...stem.split(".")];
		if (!folder && segments.at(-1) === "route") segments.pop();
		if (!folder && segments.at(-1) === "index") segments.pop();
		const path = segments
			.filter((part) => !part.startsWith("_") && !/^\(.+\)$/.test(part))
			.map((part) => part.replace(/_$/, "").replace(/\[([a-zA-Z0-9]+)\]/g, "$1"))
			.join("/")
			.toLowerCase();
		if (!folder) {
			if (path === target) return name;
		} else if (
			!path ||
			path === target ||
			target.startsWith(`${path}/`) ||
			path === `${target}/index`
		) {
			const match = await existingStartRoute(join(directory, name), target, segments);
			if (match) return `${name}/${match}`;
		}
	}
	return undefined;
}

export async function runInit(argv: readonly string[], io: CliIo): Promise<number> {
	const args = parseArgs(argv, {
		dir: "string",
		mode: "string",
		framework: "string",
		db: "string",
		auth: "string",
		accounts: "string",
		react: "boolean",
		"no-react": "boolean",
		"adapter-tests": "boolean",
		"package-manager": "string",
		install: "boolean",
		"no-install": "boolean",
		yes: "boolean",
		"dry-run": "boolean",
		json: "boolean",
	});
	noPositionals(args);
	for (const [flag, opposite] of [
		["react", "no-react"],
		["install", "no-install"],
	] as const)
		if (booleanFlag(args, flag) && booleanFlag(args, opposite))
			throw usage(`--${flag} and --${opposite} cannot be used together`);
	const dir = resolve(io.cwd, stringFlag(args, "dir") ?? ".");
	const manifest = await readManifest(join(dir, "package.json"));
	if (manifest === undefined) {
		throw new CliError(
			"NO_PROJECT",
			`No package.json in ${dir}. Run npx @rolebook/cli init inside your project`,
		);
	}
	const json = booleanFlag(args, "json");
	const dryRun = booleanFlag(args, "dry-run");
	// --json and --yes ask nothing: the plan is decided by the flags and the project alone.
	const ask = json || booleanFlag(args, "yes") ? undefined : io.ask;
	const root = await realpath(dir);
	const detection = detectStack(root, manifest, manifestAt);
	const choices = await decide(args, detection, ask, booleanFlag(args, "install"));
	const recipe: RecipeChoices = {
		mode: choices.mode.value,
		framework: choices.framework.value,
		packageManager: choices.packageManager.value,
		...(choices.db === undefined ? {} : { db: choices.db.value }),
		...(choices.auth === undefined ? {} : { auth: choices.auth.value }),
		...(choices.accounts ? { accounts: choices.accounts.value } : {}),
		...(choices.react === undefined ? {} : { react: choices.react.value }),
		adapterTests: choices.adapterTests,
	};

	const start = recipe.framework === "tanstack-start";
	// Start's default source directory is src/, so its routes go there unless only app/routes exists.
	const sourceRoutes = start ? await containedDirectory(root, ["src", "routes"], false) : undefined;
	const appRoutes =
		start && !sourceRoutes ? await containedDirectory(root, ["app", "routes"], false) : undefined;
	const routes = appRoutes ? "app/routes" : "src/routes";
	// Writing src/routes creates src/, and a second run must still find the first run's files.
	const authzParts =
		existsSync(join(root, "src")) || (start && routes === "src/routes")
			? ["src", "authz"]
			: ["lib", "authz"];
	const authz = authzParts.join("/");
	const app =
		recipe.framework === "next" && existsSync(join(root, "src", "app"))
			? "src/app"
			: recipe.framework !== "next" || existsSync(join(root, "app")) || authzParts[0] === "lib"
				? "app"
				: "src/app";
	const scaffold = recipeFiles(recipe, { authz, app, routes });
	const routesRoot = sourceRoutes ?? appRoutes;

	// Every directory on the way must be a real directory of the project, even in a dry run.
	const files: { path: string; status: FileStatus }[] = [];
	for (const file of scaffold) {
		const parts = file.path.split("/");
		const parent = await containedDirectory(root, parts.slice(0, -1), false);
		const present =
			parent !== undefined &&
			(await lstat(join(parent, parts.at(-1) as string)).then(
				() => true,
				() => false,
			));
		// An existing route can be spelled differently. Report it as a conflict, never as a write target.
		if (routesRoot && file.path.startsWith(`${routes}/`)) {
			const existing = await existingStartRoute(routesRoot, file.path.slice(routes.length + 1, -3));
			if (existing) {
				files.push({ path: `${routes}/${existing}`, status: "exists" });
				continue;
			}
		}
		files.push({ path: file.path, status: present ? "exists" : "would-create" });
	}
	if (recipe.mode === "sharing") {
		for (const base of ["lib", "src"]) {
			const directory = await containedDirectory(root, [base, "authz"], false);
			if (!directory) continue;
			// Older organization recipes predate the individual marker. Inspect their distinctive
			// bindings too, including files the requested recipe would otherwise skip.
			for (const name of [
				"policy.ts",
				"database.ts",
				"identity.ts",
				"account-session.ts",
				"context.ts",
				"auth.ts",
				"sharing.ts",
				"sharing-options.ts",
				"sqlite-schema.ts",
				"migrate.ts",
				"resources.ts",
				"env.ts",
			]) {
				const path = join(directory, name);
				const info = await lstat(path).catch(() => undefined);
				if (!info?.isFile()) continue;
				const source = readFileSync(path, "utf8");
				const marker = source.match(/^\/\/ Rolebook individual accounts \(.+\)$/m)?.[0];
				const legacy =
					/tenantColumn:\s*["']workspace_id["']|workspace_member|createBetterAuthSharing|create(?:Clerk|WorkOS)(?:Postgres|Sqlite)IdentityProjectionKit|organization\(\)|getRolebookMigrations|orgId/.test(
						source,
					);
				if (
					(marker && (!recipe.accounts || marker !== individualMarker(recipe.auth))) ||
					(recipe.accounts ? legacy : source.includes("createPostgresAccountIdentity"))
				)
					throw usage(
						`Incompatible account setup in ${base}/authz/${name}. Use a separate project or migrate the existing scaffold before changing account mode or provider.`,
					);
			}
		}
	}
	const conflicts = files.filter((file) => file.status === "exists").map((file) => file.path);

	const packages = recipePackages(recipe);
	const sqlite = packages.dependencies.includes(SQLITE_ADAPTER);
	const from = join(root, ...authzParts);
	const existingWorker =
		sqlite && recipe.auth === "better-auth" && (await usesExistingWorker(from, manifest));
	const declaredNames = everyDeclaredDependency(manifest);
	const companions =
		recipe.mode === "sharing"
			? Object.keys(SHARING_2_ONLY_PEERS).filter((name) => Object.hasOwn(declaredNames, name))
			: [];
	const recipeRanges: Readonly<Record<string, string>> = recipe.accounts
		? {
				...PACKAGE_RANGES,
				"@rolebook/sharing": "^2.0.1",
				"@rolebook/cli": "^1.3.0",
				"@rolebook/sharing-postgres": "^1.3.0",
			}
		: existingWorker
			? { ...SQLITE_PACKAGE_RANGES, [SQLITE_ADAPTER]: "^1.2.0" }
			: sqlite
				? SQLITE_PACKAGE_RANGES
				: PACKAGE_RANGES;
	// The highest Sharing floor among the recipe and the packages that need Sharing 2.x.
	const sharingRange = companions
		.map((name) => SHARING_2_ONLY_PEERS[name] as string)
		.reduce(
			(highest, range) => (satisfiesCaret(range.slice(1), highest) ? range : highest),
			recipeRanges["@rolebook/sharing"] as string,
		);
	const ranges = {
		...recipeRanges,
		"@rolebook/sharing": sharingRange,
		...(start ? { "@rolebook/server": START_SERVER_RANGE } : {}),
	};
	let dependencies = await planPackages(root, manifest, packages.dependencies, ranges);
	const devDependencies = await planPackages(root, manifest, packages.devDependencies, ranges);
	const notes = [...choices.notes];
	if (needsModuleType(choices, manifest))
		notes.push(
			'Add "type": "module" to package.json before you run the migration step. tsx otherwise compiles migrate.ts as CommonJS, which cannot load it or the Rolebook packages. The field also applies to your own .js files: rename the CommonJS ones to .cjs.',
		);
	if (start) {
		const checks = [
			await checkStartPackage(
				[from, join(root, posix.dirname(routes)), root],
				manifest,
				"@tanstack/react-start",
				START_RANGE,
				"the first with createCsrfMiddleware and its default CSRF check",
			),
			packages.dependencies.includes("@rolebook/server")
				? await checkStartPackage(
						[from],
						manifest,
						"@rolebook/server",
						START_SERVER_RANGE,
						"the first with @rolebook/server/tanstack-start",
					)
				: undefined,
		];
		notes.push(...checks.filter((note) => note !== undefined));
	}
	const sharing = dependencies.find((pkg) => pkg.name === "@rolebook/sharing");
	const postgres =
		sharing !== undefined &&
		(packages.dependencies.includes("@rolebook/sharing-postgres") ||
			Object.hasOwn(everyDeclaredDependency(manifest), "@rolebook/sharing-postgres"));
	if (sqlite) {
		const driver = packages.dependencies.includes(LIBSQL_CLIENT) ? LIBSQL_CLIENT : "bun:sqlite";
		const other = detection.database.evidence.filter(
			(name) =>
				["better-sqlite3", "sqlite3", "sqlite", LIBSQL_CLIENT].includes(name) && name !== driver,
		);
		notes.push(
			`${other.length ? `Found ${other.join(", ")}. ` : ""}This recipe uses ${driver}. Use separate connections through the same SQLite library instance for one file in a process. Mixing drivers can return stale data. If your app uses another driver, keep it in a separate process. The Bun stack requires its checked worker.`,
		);
		if (existingWorker)
			notes.push(
				"Keeping the Better Auth worker on @rolebook/sharing-sqlite ^1.2.0. Verify the lockfile and upgrade to @rolebook/sharing-sqlite ^2.0.0 with @rolebook/better-auth ^1.3.0 and @rolebook/cli ^1.2.0. Never pass a shared connection to an executor.",
			);
		const adapter = await checkSqlitePackage(from, manifest, SQLITE_ADAPTER, existingWorker);
		if (adapter.note !== undefined) notes.push(adapter.note);
		const upgrades: string[] = [];
		for (const name of [LIBSQL_CLIENT, ...Object.keys(SQLITE_2_FLOORS)]) {
			try {
				const imported = packages.dependencies.includes(name);
				const project = await checkSqlitePackage(
					root,
					manifest,
					name,
					existingWorker,
					adapter.installed,
				);
				const visible = imported
					? await checkSqlitePackage(from, manifest, name, existingWorker, adapter.installed, true)
					: project;
				for (const { note } of [project, visible])
					if (note !== undefined && !notes.includes(note)) notes.push(note);
			} catch (error) {
				if (!(error instanceof CliError) || error.code !== "INCOMPATIBLE_SHARING_SQLITE")
					throw error;
				upgrades.push(error.message);
			}
		}
		if (upgrades.length > 0) throw new CliError("INCOMPATIBLE_SHARING_SQLITE", upgrades.join(" "));
	}
	const pins =
		postgres || sharing?.status === "add" || companions.length > 0
			? await sharing1Pins(root, manifest)
			: [];
	if (companions.length > 0)
		await checkSharing2Companions(root, manifest, companions, pins, sharingRange);
	if (postgres) {
		await checkPostgresPeers(
			root,
			manifest,
			pins,
			recipeRanges["@rolebook/sharing-postgres"] as string,
			recipe.accounts || companions.length > 0 ? sharingRange : "^1.2.0 || ^2.0.0",
		);
	} else if (pins.length > 0) {
		dependencies = dependencies.map((pkg) =>
			pkg.name === "@rolebook/sharing" ? { ...pkg, range: SHARING_1_RANGE } : pkg,
		);
		notes.push(
			`@rolebook/sharing is added at ${SHARING_1_RANGE}, not ${PACKAGE_RANGES["@rolebook/sharing"]}, because ${pins.join(", ")} in package.json may only accept Sharing 1.x. Update ${pins.length === 1 ? "it" : "them"} to the release init adds for a new project, then @rolebook/sharing to ${PACKAGE_RANGES["@rolebook/sharing"]}, for audience-bound delegation grant writes.`,
		);
	}
	const spec = (pkg: PlannedPackage) => `${pkg.name}@${pkg.range}`;
	const commands: InstallCommand[] = installCommands(
		choices.packageManager.value,
		dependencies.filter((pkg) => pkg.status === "add").map(spec),
		devDependencies.filter((pkg) => pkg.status === "add").map(spec),
		[...dependencies, ...devDependencies].some((pkg) => pkg.status === "not-installed"),
	);

	const print = (lines: readonly string[]) => {
		if (!json) io.stdout(`${lines.map(safeText).join("\n")}\n`);
	};
	const showPackage = (dev: boolean) => (pkg: PlannedPackage) =>
		`  ${spec(pkg)}${dev ? " (dev)" : ""}  ${{ add: "add", declared: "declared", "not-installed": "declared, not installed" }[pkg.status]}`;
	print([
		...describe("Mode", choices.mode, (value) => value),
		...describe("Framework", choices.framework, (value) => value),
		...describe("Package manager", choices.packageManager, (value) => value),
		...describe("Database", choices.db, (value) => value),
		...describe("Accounts", choices.accounts, (value) => value),
		...describe("Sign-in", choices.auth, (value) => value),
		...describe("React", choices.react, (value) => (value ? "yes" : "no")),
		"Packages:",
		...dependencies.map(showPackage(false)),
		...devDependencies.map(showPackage(true)),
		...(commands.length === 0
			? []
			: [
					`Install commands (in ${root}):`,
					...commands.map((command) => `  ${displayCommand(command)}`),
				]),
		...(notes.length === 0 ? [] : ["Notes:", ...notes.map((note) => `  ${note}`)]),
	]);

	let write = !dryRun;
	if (write && ask !== undefined && files.some((file) => file.status === "would-create")) {
		print(["Files:", ...files.map((file) => `  ${file.path}  ${FILE_LABEL[file.status]}`)]);
		write = await confirm(ask, "Write these files?", true);
		if (!write) {
			print(["Nothing was written."]);
			return EXIT.negative;
		}
	}
	if (write) {
		for (const [index, file] of scaffold.entries()) {
			const entry = files[index] as { path: string; status: FileStatus };
			if (entry.status === "exists") continue;
			const parts = file.path.split("/");
			const parent = (await containedDirectory(root, parts.slice(0, -1), true)) as string;
			entry.status = await createExclusive(join(parent, parts.at(-1) as string), file.contents);
		}
	}

	let install: InstallStatus;
	let failed: string | undefined;
	if (commands.length === 0) install = "not-needed";
	else if (booleanFlag(args, "no-install")) install = "skipped";
	else if (dryRun) install = booleanFlag(args, "install") ? "would-run" : "skipped";
	else if (booleanFlag(args, "install")) install = "ran";
	else if (ask !== undefined)
		install = (await confirm(ask, "Run the install commands now?", false)) ? "ran" : "declined";
	else install = "skipped";
	if (install === "ran") {
		if (io.exec === undefined)
			throw new CliError("INSTALL_UNAVAILABLE", "This environment cannot run a package manager");
		for (const command of commands) {
			const status = await io.exec(command.command, command.args, {
				cwd: root,
				stdoutToStderr: json,
			});
			if (status !== 0) {
				install = "failed";
				failed = `${displayCommand(command)} exited with ${status}`;
				break;
			}
		}
	}

	const policyPath = posix.join(authz, "policy.ts");
	const nextSteps: string[] = [];
	// A declared but missing dependency still needs the note: it names the scoped packages to install.
	if (
		!Object.hasOwn(everyDeclaredDependency(manifest), CORE_PACKAGE) ||
		(await installedManifest(root, CORE_PACKAGE)) === undefined
	)
		nextSteps.push(SCOPED_PACKAGES);
	if (choices.mode.value === "core") {
		nextSteps.push(`Rename the resources and roles in ${policyPath} to your model`);
		const wiring = files.find((file) => file.path !== policyPath);
		if (wiring !== undefined)
			nextSteps.push(`Fill in getBinding in ${wiring.path} from your session`);
		if (start)
			nextSteps.push(
				`Set binding.context.tenantId in getBinding from the verified session. Use that same tenant for assignments and resource queries`,
				`Add requireBinding from ${posix.join(authz, "middleware.ts")} to protected HTTP routes (server: { middleware: [requireBinding] }) and directly called server functions (.middleware([requireBinding])). Check the resource with authorizer.bind(context.binding)`,
				"For functions called by loaders, return a refusal as data. See https://rolebook.dev/docs/tanstack-start#guard-a-server-function",
			);
	} else
		nextSteps.push(
			`Rename the resources and roles in ${policyPath} and ${posix.join(authz, "resources.ts")} to your model`,
		);
	if (install !== "ran" && install !== "not-needed")
		nextSteps.push(
			`Install the packages: ${commands.map(displayCommand).join(" && ")} (or run init again with --install)`,
		);
	if (choices.mode.value === "sharing")
		nextSteps.push(
			...sharingSteps(
				choices,
				authz,
				scaffold,
				needsModuleType(choices, manifest),
				start ? routes : undefined,
			),
		);
	if (start) {
		const marker = "@tanstack/react-start/server-only";
		for (const { path, contents } of scaffold) {
			if (!conflicts.includes(path)) continue;
			if (!(await lstat(join(root, path))).isFile()) {
				nextSteps.push(
					`${path} could not be verified. Check the linked or non-regular file against the generated setup before using it, including server-only imports and session checks`,
				);
				continue;
			}
			const source = readFileSync(join(root, path), "utf8");
			if (
				contents.includes(marker) &&
				!/^\s*import\s*["']@tanstack\/react-start\/server-only["']/m.test(source)
			)
				nextSteps.push(
					`${path} needs ${marker} to prevent browser imports. Add import "${marker}" to the kept file`,
				);
			for (const [name, needed, when] of START_NEEDS) {
				if (path === posix.join(authz, name) && source.includes(when) && !source.includes(needed))
					nextSteps.push(
						`${path} already existed without ${needed}, which the TanStack Start setup needs. Add it, or move the file away and run init again`,
					);
			}
			// Compare only the features this recipe actually generates. Better Auth's organization
			// provider, for example, supplies its own session transport.
			const required =
				basename(path) === "rolebook-provider.tsx"
					? ["scopeHeaders", "x-rolebook-actor", "x-rolebook-tenant"]
					: basename(path) === "context.ts"
						? [
								"verifiedSession",
								"matchesExpectedScope",
								"x-rolebook-actor",
								"x-rolebook-tenant",
								"VITE_CLERK_PUBLISHABLE_KEY",
							]
						: [];
			const missing = required.filter((text) => contents.includes(text) && !source.includes(text));
			if (missing.length)
				nextSteps.push(
					`${path} needs ${missing.join(", ")}. Before serving requests, back up and move the file, rerun init and port your changes while keeping the session scope checks`,
				);
		}
		const kept = conflicts.filter((path) => path.startsWith(`${routes}/`));
		if (kept.length > 0)
			nextSteps.push(
				`${kept.join(", ")} already existed and ${kept.length === 1 ? "was" : "were"} left unchanged: check that ${kept.length === 1 ? "it serves" : "they serve"} the handlers in ${authz}`,
			);
		nextSteps.push(
			`Keep the CSRF check of your server functions. ${posix.join(posix.dirname(routes), "start.ts")} replaces TanStack Start's default, so if you have that file, or add it, add createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }) to the requestMiddleware array in createStart() and keep your other middleware`,
		);
	}
	nextSteps.push(`Check the setup: npx --no rolebook doctor --policy ${policyPath}`);

	const choice = <T>(value: Choice<T> | undefined) =>
		value === undefined
			? undefined
			: {
					value: value.value,
					source: value.source,
					...(value.evidence === undefined ? {} : { evidence: value.evidence }),
				};
	emit(
		io,
		json,
		{
			mode: choices.mode.value,
			framework: choices.framework.value,
			dryRun,
			projectDir: root,
			workspaceRoot: detection.packageManager.root,
			choices: {
				mode: choice(choices.mode),
				framework: choice(choices.framework),
				packageManager: choice(choices.packageManager),
				...(choices.db === undefined ? {} : { db: choice(choices.db) }),
				...(choices.auth === undefined ? {} : { auth: choice(choices.auth) }),
				...(choices.accounts ? { accounts: choice(choices.accounts) } : {}),
				...(choices.react === undefined ? {} : { react: choice(choices.react) }),
				adapterTests: choices.adapterTests,
			},
			dependencies,
			devDependencies,
			install: {
				status: install,
				commands: commands.map((command) => ({
					command: command.command,
					args: command.args,
					display: displayCommand(command),
				})),
				...(failed === undefined ? {} : { error: failed }),
			},
			files,
			conflicts,
			notes,
			nextSteps,
		},
		() => [
			"Files:",
			...files.map((file) => `  ${file.path}  ${FILE_LABEL[file.status]}`),
			...(dryRun ? ["Dry run: nothing was written."] : []),
			...{
				"not-needed": [],
				skipped: [],
				"would-run": ["Dry run: the install commands were not run."],
				declined: [],
				ran: ["Installed the packages."],
				failed: [`Install failed: ${failed}. Run init again to retry; it skips what is done.`],
			}[install],
			"Next:",
			...nextSteps.map((step) => `  ${step}`),
		],
	);
	return install === "failed" ? EXIT.error : EXIT.ok;
}
