import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Type-checks generated files the way an application would compile them: a fresh project inside
 * the repository whose node_modules links the built @rolebook/* packages and the third-party
 * packages the recipes name, then the repository's tsc over it.
 */

const REPO = resolve(import.meta.dir, "../../..");
const STORE = join(REPO, "node_modules/.bun");

/** The third-party packages the recipes import, found in Bun's isolated store. */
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

function storePath(name: string): string {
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

export function scaffoldProject(prefix: string, manifest: object = {}): string {
	const dir = mkdtempSync(join(import.meta.dir, `.${prefix}-`));
	const nodeModules = join(dir, "node_modules");
	link(nodeModules, "@rolebook/core", REPO);
	for (const entry of readdirSync(join(REPO, "packages"))) {
		const path = join(REPO, "packages", entry, "package.json");
		if (!existsSync(path)) continue;
		const { name } = JSON.parse(readFileSync(path, "utf8")) as { name: string };
		if (name.startsWith("@rolebook/")) link(nodeModules, name, join(REPO, "packages", entry));
	}
	for (const name of THIRD_PARTY) link(nodeModules, name, storePath(name));
	writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", ...manifest }));
	return dir;
}

export function writeFiles(dir: string, files: readonly { path: string; contents: string }[]) {
	for (const file of files) {
		const path = join(dir, file.path);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, file.contents);
	}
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
			exclude: ["node_modules"],
		}),
	);
	const checked = Bun.spawnSync([join(REPO, "node_modules/.bin/tsc"), "-p", "tsconfig.json"], {
		cwd: dir,
	});
	return checked.stdout.toString() + checked.stderr.toString();
}
