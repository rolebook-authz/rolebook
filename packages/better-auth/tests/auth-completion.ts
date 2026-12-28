import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/** The key a Better Auth plugin registers an auth-completion hook under, as the framework spells it. */
export const AUTH_COMPLETION = Symbol.for("better-auth.internal.auth-completion");

/** Registers `completion` on a plugin the way the framework does: own, non-enumerable, no `hooks`. */
export function withCompletion<T extends object>(plugin: T, completion: unknown): T {
	return Object.defineProperty(plugin, AUTH_COMPLETION, { value: completion });
}

interface InstalledPackage {
	readonly root: string;
	readonly version: string;
}

/** The package `name` as `from` resolves it, found by the nearest manifest of that name. */
function installed(name: string, from: string): InstalledPackage {
	let directory = dirname(realpathSync(Bun.resolveSync(name, from)));
	for (;;) {
		try {
			const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
				readonly name?: string;
				readonly version?: string;
			};
			if (manifest.name === name && manifest.version !== undefined)
				return { root: directory, version: manifest.version };
		} catch {
			// No manifest here: look in the parent directory.
		}
		const parent = dirname(directory);
		if (parent === directory) throw new Error(`no ${name} manifest above its entry point`);
		directory = parent;
	}
}

/** The Better Auth these tests load, and the `@better-auth/core` that copy itself resolves. */
export function installedBetterAuth(): {
	readonly betterAuth: InstalledPackage;
	readonly core: InstalledPackage;
} {
	const betterAuth = installed("better-auth", import.meta.dir);
	return { betterAuth, core: installed("@better-auth/core", betterAuth.root) };
}

/**
 * Whether a Better Auth release runs auth-completion hooks, from its version alone and never from
 * whether one ran: no 1.7 release does, and 1.8 does from 1.8.0-beta.13, the first one checked. Any
 * other version has to be checked before these tests can say what to expect of it.
 */
export function dispatchesCompletion(version: string): boolean {
	if (Bun.semver.satisfies(version, ">=1.7.14 <1.8.0")) return false;
	if (Bun.semver.order(version, "1.8.0-beta.13") >= 0 && Bun.semver.order(version, "1.9.0-0") < 0)
		return true;
	throw new Error(`auth-completion dispatch of better-auth ${version} has not been checked`);
}
