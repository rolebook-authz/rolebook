import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { declaredDependencies, detectFramework, type Framework, type Manifest } from "./project.js";

export type PackageManager = "bun" | "pnpm" | "npm" | "yarn";
export type Database = "postgres" | "sqlite";
export type AuthProvider = "better-auth" | "clerk" | "workos" | "custom";

export const PACKAGE_MANAGERS: readonly PackageManager[] = ["bun", "pnpm", "npm", "yarn"];
export const DATABASES: readonly Database[] = ["postgres", "sqlite"];
export const AUTH_PROVIDERS: readonly AuthProvider[] = ["better-auth", "clerk", "workos", "custom"];
export const FRAMEWORKS: readonly Framework[] = [
	"next",
	"tanstack-start",
	"hono",
	"express",
	"fastify",
	"node",
];

/** Where a choice came from, so the plan can say which values were detected and which were given. */
export type Source = "flag" | "detected" | "prompt" | "default";

/** The lockfiles each package manager owns, in the order they are checked. */
const LOCKFILES: readonly (readonly [string, PackageManager])[] = [
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["package-lock.json", "npm"],
];

export interface PackageManagerDetection {
	/** undefined: nothing names one, or the evidence disagrees. */
	readonly name: PackageManager | undefined;
	/** The directory whose package.json or lockfile decided it: the workspace root. */
	readonly root: string;
	/** What decided it, for example "packageManager field" or "pnpm-lock.yaml". */
	readonly evidence: readonly string[];
	/** True when two package managers are named at the same level. */
	readonly ambiguous: boolean;
	/** The package managers named at that level. */
	readonly candidates: readonly PackageManager[];
}

/** The package manager named by a `packageManager` field such as "pnpm@9.1.0". */
export function packageManagerField(manifest: Manifest | undefined): PackageManager | undefined {
	const value = (manifest as { readonly packageManager?: unknown } | undefined)?.packageManager;
	if (typeof value !== "string") return undefined;
	const name = value.split("@")[0];
	return PACKAGE_MANAGERS.find((manager) => manager === name);
}

/**
 * The package manager that owns the project: the nearest directory, from the project up, whose
 * package.json has a `packageManager` field or that holds a lockfile. A `packageManager` field wins
 * over lockfiles at the same level; two different lockfiles at one level are ambiguous.
 */
export function detectPackageManager(
	dir: string,
	readManifestAt: (directory: string) => Manifest | undefined,
): PackageManagerDetection {
	let directory = dir;
	for (;;) {
		const field = packageManagerField(readManifestAt(directory));
		if (field !== undefined)
			return {
				name: field,
				root: directory,
				evidence: ["packageManager field"],
				ambiguous: false,
				candidates: [field],
			};
		const found = LOCKFILES.filter(([file]) => existsSync(join(directory, file)));
		if (found.length > 0) {
			const candidates = [...new Set(found.map(([, manager]) => manager))];
			const evidence = found.map(([file]) => file);
			const ambiguous = candidates.length > 1;
			const name = ambiguous ? undefined : candidates[0];
			return { name, root: directory, evidence, ambiguous, candidates };
		}
		const parent = dirname(directory);
		if (parent === directory)
			return { name: undefined, root: dir, evidence: [], ambiguous: false, candidates: [] };
		directory = parent;
	}
}

const has = (deps: Readonly<Record<string, string>>, name: string) => Object.hasOwn(deps, name);

/** Drivers that name exactly one database. ORMs such as Prisma and Drizzle work with both. */
const POSTGRES_DRIVERS = ["pg", "postgres", "@neondatabase/serverless", "@vercel/postgres"];
const SQLITE_DRIVERS = ["better-sqlite3", "@libsql/client", "sqlite3", "sqlite"];
const ORMS = ["prisma", "@prisma/client", "drizzle-orm", "kysely", "typeorm", "sequelize"];

export interface Candidates<T> {
	/** The one candidate the dependencies name, or undefined when none or several do. */
	readonly value: T | undefined;
	readonly candidates: readonly T[];
	/** What was seen, in package names, for the plan's notes. */
	readonly evidence: readonly string[];
}

/**
 * The database the dependencies name. Only a driver names one: an ORM alone (Prisma, Drizzle) is
 * reported as evidence but never decides between PostgreSQL and SQLite.
 */
export function detectDatabase(
	manifest: Manifest,
): Candidates<Database> & { readonly orms: readonly string[] } {
	const deps = declaredDependencies(manifest);
	const postgres = POSTGRES_DRIVERS.filter((name) => has(deps, name));
	const sqlite = SQLITE_DRIVERS.filter((name) => has(deps, name));
	const orms = ORMS.filter((name) => has(deps, name));
	const candidates: Database[] = [];
	if (postgres.length > 0) candidates.push("postgres");
	if (sqlite.length > 0) candidates.push("sqlite");
	return {
		value: candidates.length === 1 ? candidates[0] : undefined,
		candidates,
		evidence: [...postgres, ...sqlite],
		orms,
	};
}

const AUTH_PACKAGES: Readonly<Record<Exclude<AuthProvider, "custom">, (name: string) => boolean>> =
	{
		"better-auth": (name) => name === "better-auth",
		clerk: (name) => name.startsWith("@clerk/"),
		workos: (name) =>
			name.startsWith("@workos-inc/") || name === "@workos/authkit-tanstack-react-start",
	};

/** The sign-in provider the dependencies name. "custom" is never detected: it is a choice. */
export function detectAuth(manifest: Manifest): Candidates<AuthProvider> {
	const names = Object.keys(declaredDependencies(manifest)).sort();
	const candidates: AuthProvider[] = [];
	const evidence: string[] = [];
	for (const [provider, matches] of Object.entries(AUTH_PACKAGES)) {
		const seen = names.filter(matches);
		if (seen.length > 0) {
			candidates.push(provider as AuthProvider);
			evidence.push(...seen);
		}
	}
	return { value: candidates.length === 1 ? candidates[0] : undefined, candidates, evidence };
}

export function detectReact(manifest: Manifest): boolean {
	return has(declaredDependencies(manifest), "react");
}

export interface StackDetection {
	readonly framework: Framework;
	readonly packageManager: PackageManagerDetection;
	readonly database: ReturnType<typeof detectDatabase>;
	readonly auth: Candidates<AuthProvider>;
	readonly react: boolean;
}

export function detectStack(
	dir: string,
	manifest: Manifest,
	readManifestAt: (directory: string) => Manifest | undefined,
): StackDetection {
	return {
		framework: detectFramework(manifest),
		packageManager: detectPackageManager(dir, readManifestAt),
		database: detectDatabase(manifest),
		auth: detectAuth(manifest),
		react: detectReact(manifest),
	};
}

export interface InstallCommand {
	readonly command: PackageManager;
	readonly args: readonly string[];
}

/** The commands that add `dependencies` and `devDependencies` (name@range) with a package manager. */
export function installCommands(
	manager: PackageManager,
	dependencies: readonly string[],
	devDependencies: readonly string[],
	reinstall: boolean,
): InstallCommand[] {
	const add = manager === "npm" ? ["install"] : ["add"];
	const dev = manager === "bun" || manager === "yarn" ? "--dev" : "--save-dev";
	const commands: InstallCommand[] = [];
	if (dependencies.length > 0) commands.push({ command: manager, args: [...add, ...dependencies] });
	if (devDependencies.length > 0)
		commands.push({ command: manager, args: [...add, dev, ...devDependencies] });
	// Everything is declared but something is missing from node_modules: an interrupted install.
	if (commands.length === 0 && reinstall) commands.push({ command: manager, args: ["install"] });
	return commands;
}

/** A command as a person would type it, quoting arguments a POSIX shell would split or expand. */
export function displayCommand(command: InstallCommand): string {
	return [command.command, ...command.args]
		.map((part) => (/^[\w@/.^~=:+-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`))
		.join(" ");
}
