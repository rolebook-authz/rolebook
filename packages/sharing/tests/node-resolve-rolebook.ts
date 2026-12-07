/**
 * Preload for the in-repo Node smoke (`node --import ./tests/node-resolve-rolebook.ts`).
 *
 * Bun installs `@rolebook/core` into this package as a copy taken at `bun install` time, before the
 * repository root is built. The installed runtime fixtures do not use this resolver. They import
 * the packed tarball. This preload only lets the existing scenario reach the workspace build.
 */
import { registerHooks } from "node:module";

const rootBuild = new URL("../../../dist/index.js", import.meta.url).href;

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "@rolebook/core") return { url: rootBuild, shortCircuit: true };
		return nextResolve(specifier, context);
	},
});
