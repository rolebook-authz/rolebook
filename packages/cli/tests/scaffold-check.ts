import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Type-checks generated files the way an application would compile them: a fresh project
 * whose node_modules links the built @rolebook/* packages and the third-party
 * packages the recipes name, then the repository's tsc over it.
 */

const REPO = resolve(import.meta.dir, "../../..");
const STORE = join(REPO, "node_modules/.bun");

/** The third-party packages the recipes import, from the root install or Bun's isolated store. */
const THIRD_PARTY = [
	"pg",
	"@types/pg",
	"@libsql/client",
	"@types/bun",
	"bun-types",
	"@types/node",
	"@types/react",
	"react",
	"nanostores",
	"better-auth",
	"@clerk/backend",
	"@workos-inc/node",
	"hono",
];

function installedPath(name: string): string {
	// The store can hold several versions of a package, so prefer the one the root depends on.
	const direct = join(REPO, "node_modules", name);
	if (existsSync(direct)) return direct;
	const prefix = `${name.replace("/", "+")}@`;
	const entries = readdirSync(STORE)
		.filter((entry) => entry.startsWith(prefix))
		.sort()
		.reverse();
	const entry = entries[0];
	if (entry === undefined) throw new Error(`${name} is not installed`);
	return join(STORE, entry, "node_modules", name);
}

function link(nodeModules: string, name: string, target: string): void {
	const path = join(nodeModules, name);
	mkdirSync(dirname(path), { recursive: true });
	if (!existsSync(path)) symlinkSync(target, path, "dir");
}

/** Every @rolebook/* package in this repository, with its directory. */
function rolebookPackages(): Map<string, string> {
	const packages = new Map([["@rolebook/core", REPO]]);
	for (const entry of readdirSync(join(REPO, "packages"))) {
		const path = join(REPO, "packages", entry, "package.json");
		if (!existsSync(path)) continue;
		const { name } = JSON.parse(readFileSync(path, "utf8")) as { name: string };
		if (name.startsWith("@rolebook/")) packages.set(name, join(REPO, "packages", entry));
	}
	return packages;
}

export function linkBuiltPackages(dir: string): void {
	const nodeModules = join(dir, "node_modules");
	for (const [name, path] of rolebookPackages()) link(nodeModules, name, path);
	for (const name of THIRD_PARTY) link(nodeModules, name, installedPath(name));
}

export function writeFiles(dir: string, files: readonly { path: string; contents: string }[]) {
	for (const file of files) {
		const path = join(dir, file.path);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, file.contents);
	}
}

/** The versions the TanStack Start example pins, so a generated app runs on the documented ones. */
const START_MODULES = join(REPO, "examples/tanstack-start/node_modules");
const START_PACKAGES = [
	"@tanstack/react-router",
	"@tanstack/react-start",
	"@vitejs/plugin-react",
	"react",
	"react-dom",
	"vite",
];

/** Puts a minimal TanStack Start app around the generated files, with `source` as its source directory. */
export function startApp(dir: string, source = "src"): void {
	for (const name of START_PACKAGES)
		link(join(dir, "node_modules"), name, join(START_MODULES, name));
	writeFiles(dir, [
		{
			path: "vite.config.mjs",
			contents: `import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
export default {
	envDir: false,
	logLevel: "warn",
	plugins: [tanstackStart({ srcDirectory: ${JSON.stringify(source)} }), viteReact()],
	// The packages are links into this repository. Load them at run time, as installed ones would be.
	environments: { ssr: { resolve: { external: ${JSON.stringify([...rolebookPackages().keys()])} } } },
};
`,
		},
		{
			path: `${source}/router.tsx`,
			contents: `import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
export const getRouter = () => createRouter({ routeTree });
declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
`,
		},
		{
			path: `${source}/routes/__root.tsx`,
			contents: `import { createRootRoute, Outlet, Scripts } from "@tanstack/react-router";
export const Route = createRootRoute({
	component: () => (
		<html lang="en">
			<body>
				<Outlet />
				<Scripts />
			</body>
		</html>
	),
});
`,
		},
	]);
}

/** Writes routeTree.gen.ts with the router's own generator, which a build would run. */
export async function generateRouteTree(dir: string, source = "src"): Promise<void> {
	const path = join(installedPath("@tanstack/router-generator"), "dist/esm/index.js");
	const { Generator, getConfig } = await import(path);
	const config = getConfig(
		{
			routesDirectory: join(dir, source, "routes"),
			generatedRouteTree: join(dir, source, "routeTree.gen.ts"),
			disableLogging: true,
			// Start's plugin ends the file with a declaration for this module, which adds its route types.
			routeTreeFileFooter: ["import type {} from '@tanstack/react-start'"],
		},
		dir,
	);
	await new Generator({ config, root: dir }).run();
}

/** tsc's output over the project's .ts and .tsx files: "" when they compile. */
export function typecheck(dir: string, options: { readonly bun?: boolean } = {}): string {
	writeFileSync(
		join(dir, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "ESNext",
				moduleResolution: "bundler",
				strict: true,
				exactOptionalPropertyTypes: true,
				noUncheckedIndexedAccess: true,
				noUnusedLocals: true,
				noUnusedParameters: true,
				noEmit: true,
				skipLibCheck: true,
				jsx: "react-jsx",
				lib: ["ES2022", "DOM", "DOM.Iterable"],
				types: options.bun === true ? ["bun"] : ["node"],
			},
			include: ["**/*.ts", "**/*.tsx"],
			exclude: ["node_modules", "dist"],
		}),
	);
	const checked = Bun.spawnSync([join(REPO, "node_modules/.bin/tsc"), "-p", "tsconfig.json"], {
		cwd: dir,
	});
	return checked.stdout.toString() + checked.stderr.toString();
}
