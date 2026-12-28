import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface Manifest {
	readonly name?: string;
	readonly version?: string;
	readonly type?: string;
	readonly dependencies?: Readonly<Record<string, string>>;
	readonly devDependencies?: Readonly<Record<string, string>>;
	readonly peerDependencies?: Readonly<Record<string, string>>;
	readonly optionalDependencies?: Readonly<Record<string, string>>;
	readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

export async function readManifest(path: string): Promise<Manifest | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"));
		return value !== null && typeof value === "object" && !Array.isArray(value)
			? (value as Manifest)
			: undefined;
	} catch {
		return undefined;
	}
}

/** The Core package every Rolebook package peers on. */
export const CORE_PACKAGE = "@rolebook/core";

/** The unscoped npm name, held by an unrelated project: never a Rolebook package. */
export const UNRELATED_PACKAGE = "rolebook";

/** Where Rolebook is on npm: the scoped packages, never the unrelated unscoped "rolebook". */
export const SCOPED_PACKAGES =
	'Rolebook packages are on npm under the @rolebook scope: install @rolebook/core (and @rolebook/sharing for Sharing). Do not install the npm package named "rolebook": it is unrelated.';

/** The installed manifest of `name`, looked up the way Node does: node_modules up the tree. */
export async function installedManifest(
	from: string,
	name: string,
): Promise<{ readonly path: string; readonly manifest: Manifest } | undefined> {
	let directory = from;
	for (;;) {
		const path = join(directory, "node_modules", ...name.split("/"), "package.json");
		const manifest = await readManifest(path);
		if (manifest !== undefined) return { path, manifest };
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

/**
 * An empty record keyed by package names read from a manifest. It has no prototype, so a package
 * named `constructor`, `toString`, `hasOwnProperty` or `__proto__` is an entry like any other: never
 * an inherited member found by a lookup, and never the record's prototype.
 */
function byPackageName<T>(): Record<string, T> {
	return Object.create(null) as Record<string, T>;
}

/** `devDependencies` then `dependencies` (a name in both keeps its `dependencies` range). */
export function declaredDependencies(manifest: Manifest): Record<string, string> {
	return Object.assign(byPackageName<string>(), manifest.devDependencies, manifest.dependencies);
}

/**
 * Every package the manifest declares in any dependency section (`dependencies`,
 * `devDependencies`, `optionalDependencies` and `peerDependencies`), with its range: a package
 * declared in any of them is already part of the project and is never planned as a new install.
 * When two sections name one package, the range shown is the one npm installs:
 * `optionalDependencies` wins (npm lets it override `dependencies`), then `dependencies`, then
 * `devDependencies`, then `peerDependencies`. A check that must hold whatever is resolved reads
 * every range instead (everyDeclaredRange). Only string ranges are taken.
 */
export function everyDeclaredDependency(manifest: Manifest): Record<string, string> {
	const declared = byPackageName<string>();
	for (const [name, ranges] of Object.entries(everyDeclaredRange(manifest)))
		declared[name] = ranges[ranges.length - 1] as string;
	return declared;
}

/**
 * Every range the manifest declares for each package, across `peerDependencies`,
 * `devDependencies`, `dependencies` and `optionalDependencies`, in that order. A package declared
 * in more than one section has every one of its ranges here: which one the package manager
 * resolves depends on the manager (npm lets `optionalDependencies` override `dependencies`), so a
 * check that must hold whatever is resolved considers all of them. Only string ranges are taken.
 */
export function everyDeclaredRange(manifest: Manifest): Record<string, readonly string[]> {
	const declared = byPackageName<string[]>();
	for (const section of [
		manifest.peerDependencies,
		manifest.devDependencies,
		manifest.dependencies,
		manifest.optionalDependencies,
	]) {
		if (section === null || typeof section !== "object") continue;
		for (const [name, range] of Object.entries(section))
			if (typeof range === "string") (declared[name] ??= []).push(range);
	}
	return declared;
}

export type Framework = "next" | "tanstack-start" | "hono" | "express" | "fastify" | "node";

/**
 * The package that names each framework, in the order they are checked. A full-stack framework comes
 * before the servers an application can also run inside it. TanStack Router and Query are libraries
 * that many frameworks use, so neither names one.
 */
const FRAMEWORK_PACKAGES: readonly (readonly [Exclude<Framework, "node">, string])[] = [
	["next", "next"],
	["tanstack-start", "@tanstack/react-start"],
	["hono", "hono"],
	["express", "express"],
	["fastify", "fastify"],
];

/** The first framework the project depends on, in this order. */
export function detectFramework(manifest: Manifest): Framework {
	const deps = declaredDependencies(manifest);
	return FRAMEWORK_PACKAGES.find(([, name]) => Object.hasOwn(deps, name))?.[0] ?? "node";
}

/**
 * Whether `version` satisfies a caret range ("^1.0.0", "^0.1.0") or a union of caret ranges
 * ("^1.0.0 || ^2.0.0", as Rolebook publishes peers that accept two majors). A union is satisfied
 * when any arm is; it is false only when every arm is a caret range the version misses.
 * undefined: not a caret range or union of them.
 */
export function satisfiesCaret(version: string, range: string): boolean | undefined {
	if (range.includes("||")) {
		const arms = range.split("||").map((arm) => arm.trim());
		let unknown = false;
		for (const arm of arms) {
			const result = arm.includes("||") ? undefined : satisfiesCaret(version, arm);
			if (result === true) return true;
			if (result === undefined) unknown = true;
		}
		return unknown ? undefined : false;
	}
	const parse = (text: string) => {
		// Build metadata (+sha.1) does not take part in precedence.
		const match = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
		return match ? ([Number(match[1]), Number(match[2]), Number(match[3])] as const) : undefined;
	};
	if (!range.startsWith("^")) return undefined;
	const floor = parse(range.slice(1));
	const actual = parse(version);
	if (floor === undefined) return undefined;
	// A prerelease (4.1.0-beta.1) never satisfies a plain caret range, as in npm.
	if (actual === undefined) return false;
	const [fMajor, fMinor, fPatch] = floor;
	const [major, minor, patch] = actual;
	if (fMajor > 0)
		return major === fMajor && (minor > fMinor || (minor === fMinor && patch >= fPatch));
	if (fMinor > 0) return major === 0 && minor === fMinor && patch >= fPatch;
	return major === 0 && minor === 0 && patch === fPatch;
}
