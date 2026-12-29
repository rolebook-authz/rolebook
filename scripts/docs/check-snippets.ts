// Checks the code in the docs (docs/site/**/*.mdx) against the built Rolebook packages:
//
// 1. Every ```ts block is type-checked as a module that imports the real packages, resolved through
//    their package.json exports exactly as an application resolves them. Fence options, after the
//    language: `group=<name>` joins the blocks of one page that share the name into one module, in
//    page order; `prelude=<name>` puts the declarations of scripts/docs/snippets/<name>.ts above the
//    block, unseen by readers; `no-check` skips a block that is deliberately partial (use sparingly).
// 2. A ```ts api=<module> block is an API signature: each declaration in it must equal (ignoring
//    comments, whitespace, `export` and `declare`) a declaration in that module's built .d.ts files.
//    With `summary`, only the declaration's kind and name must match, for a constant whose literal
//    type is too large to show (the prose then describes it).
// 3. Every export of every public entry point has a heading on its API page, and every export
//    declared by the package itself has a signature block there.
//
// Run `bun run build` and `bun run build:packages` at the repository root first: the packages are
// checked from their dist/ output. `bun scripts/docs/check-snippets.ts --print <module>` prints the
// signature of every export of a module, ready to paste into an API page.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-v6";

const SCRIPTS_DOCS = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SCRIPTS_DOCS, "..", "..");
const CONTENT = join(REPO, "docs", "site");
const PRELUDES = join(SCRIPTS_DOCS, "snippets");
const OUT = join(SCRIPTS_DOCS, ".snippets");

/** Where each module a snippet may import is installed: our packages, and the providers they adapt. */
const MODULES: Record<string, string> = {
	"@rolebook/core": ".",
	"@rolebook/sharing": "packages/sharing",
	"@rolebook/sharing-postgres": "packages/sharing-postgres",
	"@rolebook/sharing-sqlite": "packages/sharing-sqlite",
	"@rolebook/sharing-testkit": "packages/sharing-testkit",
	"@rolebook/query-testkit": "packages/query-testkit",
	"@rolebook/query-postgres": "packages/query-postgres",
	"@rolebook/sharing-better-auth": "packages/sharing-better-auth",
	"@rolebook/sharing-clerk": "packages/sharing-clerk",
	"@rolebook/sharing-workos": "packages/sharing-workos",
	"@rolebook/teams": "packages/teams",
	"@rolebook/http": "packages/http",
	"@rolebook/server": "packages/server",
	"@rolebook/client": "packages/client",
	"@rolebook/react": "packages/react",
	"@rolebook/cli": "packages/cli",
	"@rolebook/migrate": "packages/migrate",
	"@rolebook/scalars-p1": "packages/scalars-p1",
	"@rolebook/decision-service": "packages/decision-service",
	"@rolebook/offline": "packages/offline",
	"@rolebook/guardrails": "packages/guardrails",
	"@rolebook/ai": "packages/ai",
	"@rolebook/vercel-ai-sdk": "packages/vercel-ai-sdk",
	"@rolebook/tanstack-ai": "packages/tanstack-ai",
	"@rolebook/mcp": "packages/mcp",
	"@rolebook/better-auth": "packages/better-auth",
	"@rolebook/console-connector": "packages/console-connector",
	"@rolebook/console-protocol": "packages/console-protocol",
	ai: "packages/vercel-ai-sdk/node_modules/ai",
	"@tanstack/ai": "packages/tanstack-ai/node_modules/@tanstack/ai",
	"@ai-sdk/mcp": "packages/vercel-ai-sdk/node_modules/@ai-sdk/mcp",
	zod: "packages/vercel-ai-sdk/node_modules/zod",
	hono: "node_modules/hono",
	express: "node_modules/express",
	"@types/express": "node_modules/@types/express",
	fastify: "node_modules/fastify",
	"better-auth": "packages/sharing-better-auth/node_modules/better-auth",
	"@clerk/backend": "packages/sharing-clerk/node_modules/@clerk/backend",
	"@workos-inc/node": "packages/sharing-workos/node_modules/@workos-inc/node",
	pg: "packages/sharing-postgres/node_modules/pg",
	postgres: "packages/sharing-postgres/node_modules/postgres",
	"drizzle-orm": "packages/sharing-postgres/node_modules/drizzle-orm",
	"@prisma/adapter-pg": "packages/better-auth/node_modules/@prisma/adapter-pg",
	"@prisma/client-runtime-utils":
		"packages/sharing-postgres/node_modules/@prisma/client-runtime-utils",
	"@types/pg": "packages/sharing-postgres/node_modules/@types/pg",
	"@electric-sql/pglite": "packages/sharing-postgres/node_modules/@electric-sql/pglite",
	"@libsql/client": "packages/sharing-sqlite/node_modules/@libsql/client",
	"@tanstack/react-query": "examples/tanstack-start/node_modules/@tanstack/react-query",
	"@tanstack/react-router": "examples/tanstack-start/node_modules/@tanstack/react-router",
	"@tanstack/react-router-ssr-query":
		"examples/tanstack-start/node_modules/@tanstack/react-router-ssr-query",
	"@tanstack/react-start": "examples/tanstack-start/node_modules/@tanstack/react-start",
	"@sentry/node": "node_modules/@sentry/node",
	"@types/node": "node_modules/@types/node",
	"@types/bun": "node_modules/@types/bun",
};

/**
 * Every public entry point, and the page that documents its exports. A large reference lists the
 * pages it is split into as `parts`: the headings and signature blocks of `page` and every part
 * together must cover the exports.
 */
export const ENTRY_POINTS: readonly {
	readonly module: string;
	readonly page: string;
	readonly parts?: readonly string[];
}[] = [
	{ module: "@rolebook/core", page: "api/index.mdx" },
	{ module: "@rolebook/core/middleware/hono", page: "api/hono.mdx" },
	{ module: "@rolebook/core/middleware/express", page: "api/express.mdx" },
	{ module: "@rolebook/core/middleware/fastify", page: "api/fastify.mdx" },
	{ module: "@rolebook/core/authoring", page: "api/authoring.mdx" },
	{ module: "@rolebook/core/query-analysis", page: "api/query-analysis.mdx" },
	{
		module: "@rolebook/sharing",
		page: "sharing/api.mdx",
		parts: [
			"sharing/api-setup.mdx",
			"sharing/api-commands.mdx",
			"sharing/api-policy.mdx",
			"sharing/api-delegation.mdx",
			"sharing/api-adapters.mdx",
			"sharing/api-errors.mdx",
		],
	},
	{ module: "@rolebook/sharing/agent-runs", page: "sharing/agent-runs.mdx" },
	{ module: "@rolebook/sharing/checkpoints", page: "sharing/checkpoints.mdx" },
	{ module: "@rolebook/sharing/mandate-requests", page: "sharing/mandate-requests.mdx" },
	{ module: "@rolebook/sharing-postgres", page: "sharing-postgres/api.mdx" },
	{ module: "@rolebook/sharing-postgres/postgres-js", page: "sharing-postgres/api.mdx" },
	{ module: "@rolebook/sharing-postgres/guardrails", page: "sharing-postgres/api.mdx" },
	{ module: "@rolebook/sharing-postgres/mandate-requests", page: "sharing/mandate-requests.mdx" },
	{ module: "@rolebook/sharing-sqlite", page: "sharing-sqlite/api.mdx" },
	{ module: "@rolebook/sharing-sqlite/bun", page: "sharing-sqlite/api.mdx" },
	{ module: "@rolebook/sharing-sqlite/bun-query", page: "sharing-sqlite/api.mdx" },
	{ module: "@rolebook/sharing-sqlite/libsql", page: "sharing-sqlite/api.mdx" },
	{ module: "@rolebook/sharing-sqlite/guardrails", page: "sharing-sqlite/api.mdx" },
	{ module: "@rolebook/sharing-sqlite/mandate-requests", page: "sharing/mandate-requests.mdx" },
	{ module: "@rolebook/teams", page: "teams/api.mdx" },
	{ module: "@rolebook/teams/sql", page: "teams/api.mdx" },
	{ module: "@rolebook/teams/better-auth", page: "teams/api.mdx" },
	{ module: "@rolebook/teams/sqlite", page: "teams/api.mdx" },
	{ module: "@rolebook/sharing-testkit", page: "sharing-testkit.mdx" },
	{ module: "@rolebook/sharing-testkit/mandate-requests", page: "sharing-testkit.mdx" },
	{ module: "@rolebook/query-testkit", page: "api/query-testkit.mdx" },
	{ module: "@rolebook/query-postgres", page: "api/query-postgres.mdx" },
	{ module: "@rolebook/sharing-better-auth", page: "sharing-better-auth.mdx" },
	{ module: "@rolebook/sharing-clerk/postgres", page: "sharing-clerk.mdx" },
	{ module: "@rolebook/sharing-clerk/sqlite", page: "sharing-clerk.mdx" },
	{ module: "@rolebook/sharing-clerk", page: "sharing-clerk.mdx" },
	{ module: "@rolebook/sharing-workos/postgres", page: "sharing-workos.mdx" },
	{ module: "@rolebook/sharing-workos/sqlite", page: "sharing-workos.mdx" },
	{ module: "@rolebook/sharing-workos", page: "sharing-workos.mdx" },
	{ module: "@rolebook/http", page: "http-api/http.mdx" },
	{ module: "@rolebook/http/webhooks", page: "sharing/webhooks.mdx" },
	{ module: "@rolebook/server", page: "http-api/server.mdx" },
	{ module: "@rolebook/server/hono", page: "http-api/server.mdx" },
	{ module: "@rolebook/server/next", page: "http-api/server.mdx" },
	{ module: "@rolebook/server/tanstack-start", page: "http-api/server.mdx" },
	{ module: "@rolebook/server/core", page: "http-api/server.mdx" },
	{ module: "@rolebook/server/webhooks", page: "sharing/webhooks.mdx" },
	{ module: "@rolebook/client", page: "http-api/client.mdx" },
	{ module: "@rolebook/react", page: "react.mdx" },
	{ module: "@rolebook/react/core", page: "react.mdx" },
	{ module: "@rolebook/react/admin", page: "react-admin.mdx" },
	{ module: "@rolebook/cli", page: "cli.mdx" },
	{ module: "@rolebook/migrate", page: "migrate.mdx" },
	{ module: "@rolebook/migrate/casbin", page: "migrate.mdx" },
	{ module: "@rolebook/scalars-p1", page: "scalars-p1.mdx" },
	{ module: "@rolebook/decision-service", page: "decision-service.mdx" },
	{ module: "@rolebook/decision-service/server", page: "decision-service-deployment.mdx" },
	{ module: "@rolebook/decision-service/jwks", page: "decision-service-deployment.mdx" },
	{ module: "@rolebook/decision-service/mtls", page: "decision-service-deployment.mdx" },
	{
		module: "@rolebook/decision-service/sharing-postgres",
		page: "decision-service-deployment.mdx",
	},
	{ module: "@rolebook/decision-service/sharing-sqlite", page: "decision-service-deployment.mdx" },
	{ module: "@rolebook/offline", page: "offline.mdx" },
	{ module: "@rolebook/guardrails", page: "guardrails.mdx" },
	{ module: "@rolebook/ai", page: "ai-tools.mdx" },
	{ module: "@rolebook/ai/adapter", page: "ai-tools.mdx" },
	{ module: "@rolebook/vercel-ai-sdk", page: "ai-tools.mdx" },
	{ module: "@rolebook/tanstack-ai", page: "ai-tools.mdx" },
	{ module: "@rolebook/mcp", page: "ai-tools.mdx" },
	{ module: "@rolebook/better-auth", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/core", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/postgres", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/sqlite", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/drizzle", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/prisma", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/client", page: "better-auth.mdx" },
	{ module: "@rolebook/better-auth/react", page: "better-auth.mdx" },
	{ module: "@rolebook/console-connector", page: "connect-to-rolebook-console.mdx" },
];

/** Package exports that have no API page, and why. Every other export must be in ENTRY_POINTS. */
export const UNDOCUMENTED_EXPORTS: ReadonlyMap<string, string> = new Map([
	["@rolebook/sharing/internal/identity-sync", "internal synchronization for provider kits"],
	["@rolebook/http/openapi.json", "a JSON document, not a TypeScript module"],
	[
		"@rolebook/scalars-p1/fixtures/p1-v1.json",
		"exact-byte JSON conformance fixtures, not a TypeScript module",
	],
	[
		"@rolebook/console-protocol",
		"the wire contract shared with Rolebook Console, documented in its README; applications use @rolebook/console-connector",
	],
	[
		"@rolebook/console-protocol/testing",
		"Bun test tooling for connector implementations, documented in the package README",
	],
	[
		"@rolebook/sharing/internal/transaction-runtime",
		"internal plumbing for the first-party SQL adapters, not application API",
	],
	[
		"@rolebook/sharing/internal/delegation",
		"internal delegation building blocks and uncomposed write-outcome helpers, not public application API",
	],
	[
		"@rolebook/sharing-postgres/internal/executor-identity",
		"internal executor-to-pool check for @rolebook/better-auth, not application API",
	],
]);

/**
 * Compares ENTRY_POINTS with the `exports` of every first-party package in MODULES. Reports a
 * manifest export that is neither in ENTRY_POINTS nor in UNDOCUMENTED_EXPORTS, and a listed module
 * that no manifest exports.
 */
export function checkEntryPointList(
	readManifest: (location: string) => { exports?: Record<string, unknown> },
): string[] {
	const exported = new Set<string>();
	for (const [name, location] of Object.entries(MODULES)) {
		if (!name.startsWith("@rolebook/")) continue;
		for (const subpath of Object.keys(readManifest(location).exports ?? {}))
			exported.add(subpath === "." ? name : `${name}/${subpath.replace(/^\.\//, "")}`);
	}
	const listed = new Set(ENTRY_POINTS.map((entry) => entry.module));
	const errors: string[] = [];
	for (const module of [...exported].sort())
		if (!listed.has(module) && !UNDOCUMENTED_EXPORTS.has(module))
			errors.push(
				`${module} is exported by its package.json but missing from ENTRY_POINTS in scripts/docs/check-snippets.ts`,
			);
	for (const module of [...listed, ...UNDOCUMENTED_EXPORTS.keys()])
		if (!exported.has(module))
			errors.push(`scripts/docs/check-snippets.ts lists ${module}, which no package.json exports`);
	return errors;
}

const COMPILER_OPTIONS: ts.CompilerOptions = {
	target: ts.ScriptTarget.ES2023,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
	types: ["node", "bun"],
	strict: true,
	exactOptionalPropertyTypes: true,
	noUncheckedIndexedAccess: true,
	noImplicitOverride: true,
	isolatedModules: true,
	skipLibCheck: true,
	noEmit: true,
	esModuleInterop: true,
	resolveJsonModule: true,
};

interface Fence {
	readonly file: string;
	/** 1-based line of the first body line in the MDX file. */
	readonly line: number;
	readonly lang: string;
	readonly body: string;
	readonly options: ReadonlyMap<string, string | true>;
}

const KNOWN_OPTIONS = new Set([
	"title",
	"group",
	"prelude",
	"api",
	"summary",
	"no-check",
	"lineNumbers",
]);

class DocsError extends Error {}

function walk(dir: string, suffix: string): string[] {
	return readdirSync(dir, { withFileTypes: true })
		.flatMap((entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return walk(path, suffix);
			return entry.name.endsWith(suffix) ? [path] : [];
		})
		.sort();
}

function parseOptions(info: string, where: string): Map<string, string | true> {
	const options = new Map<string, string | true>();
	for (const match of info.matchAll(/([A-Za-z][\w-]*)(?:=(?:"([^"]*)"|(\S+)))?/g)) {
		const key = match[1] ?? "";
		if (!KNOWN_OPTIONS.has(key))
			throw new DocsError(`${where}: unknown code block option "${key}"`);
		options.set(key, match[2] ?? match[3] ?? true);
	}
	return options;
}

/** The fenced code blocks of an MDX file, in order. Fences may be indented inside JSX. */
export function fencesOf(file: string, text: string): Fence[] {
	const lines = text.split("\n");
	const fences: Fence[] = [];
	for (let index = 0; index < lines.length; index++) {
		const open = /^(\s*)(`{3,})(\S*)\s*(.*)$/.exec(lines[index] ?? "");
		if (!open) continue;
		const [, indent = "", ticks = "", lang = "", info = ""] = open;
		const where = `${relative(REPO, file)}:${index + 1}`;
		const body: string[] = [];
		let end = index + 1;
		for (; end < lines.length; end++) {
			const line = lines[end] ?? "";
			if (line.trim() === ticks) break;
			body.push(line.startsWith(indent) ? line.slice(indent.length) : line.trimStart());
		}
		if (end === lines.length) throw new DocsError(`${where}: code block is not closed`);
		fences.push({
			file,
			line: index + 2,
			lang,
			body: body.join("\n"),
			options: parseOptions(info, where),
		});
		index = end;
	}
	return fences;
}

function headingsOf(text: string): Set<string> {
	const headings = new Set<string>();
	let inFence = false;
	for (const line of text.split("\n")) {
		if (/^\s*`{3,}/.test(line)) inFence = !inFence;
		if (inFence) continue;
		const match = /^#{2,6}\s+(.+?)\s*$/.exec(line);
		if (match?.[1]) headings.add(match[1].replaceAll("`", "").trim());
	}
	return headings;
}

/** Installs the modules snippets import, as an application would have them, under .snippets/. */
function prepareOutput(directory = OUT): void {
	for (const [name, location] of Object.entries(MODULES)) {
		const target = join(REPO, location);
		if (!existsSync(target))
			throw new DocsError(
				`${name} is not installed at ${location}: run \`bun ci\` at the repository root first`,
			);
		const link = join(directory, "node_modules", ...name.split("/"));
		mkdirSync(dirname(link), { recursive: true });
		symlinkSync(realpathSync(target), link, "dir");
	}
}

interface Segment {
	readonly start: number;
	readonly lines: number;
	readonly source: string;
	readonly sourceLine: number;
}

interface Snippet {
	readonly path: string;
	readonly segments: Segment[];
	text: string;
}

function lineCount(text: string): number {
	return text.split("\n").length;
}

function append(snippet: Snippet, text: string, source: string, sourceLine: number): void {
	// The text so far ends with a newline, so its line count is the 0-based index of the next line.
	const start = snippet.text.split("\n").length - 1;
	snippet.segments.push({ start, lines: lineCount(text), source, sourceLine });
	snippet.text += `${text}\n`;
}

function prelude(name: string): { text: string; path: string } {
	const path = join(PRELUDES, `${name}.ts`);
	if (!existsSync(path)) throw new DocsError(`unknown prelude "${name}" (${relative(REPO, path)})`);
	return { text: readFileSync(path, "utf8").trimEnd(), path };
}

// The README must compile without application-specific declarations.
function readmeSnippet(text: string, directory = OUT): Snippet {
	const file = join(REPO, "README.md");
	const snippet: Snippet = { path: join(directory, "README.ts"), segments: [], text: "" };
	const examples = fencesOf(file, text).filter((f) => ["ts", "typescript"].includes(f.lang));
	if (!examples.length) throw new DocsError("README.md: missing TypeScript examples");
	for (const fence of examples) append(snippet, fence.body, file, fence.line);
	return snippet;
}

function snippetsOf(fences: readonly Fence[], directory = OUT): Snippet[] {
	const snippets: Snippet[] = [];
	const groups = new Map<string, Snippet>();
	for (const fence of fences) {
		if (!["ts", "typescript"].includes(fence.lang)) continue;
		if (fence.options.has("no-check") || fence.options.has("api")) continue;
		const page = relative(CONTENT, fence.file)
			.replace(/\.mdx$/, "")
			.split(sep)
			.join("__");
		const group = fence.options.get("group");
		let snippet = typeof group === "string" ? groups.get(group) : undefined;
		if (!snippet) {
			const name = typeof group === "string" ? `group-${group}` : `line-${fence.line}`;
			snippet = { path: join(directory, page, `${name}.ts`), segments: [], text: "" };
			snippets.push(snippet);
			if (typeof group === "string") groups.set(group, snippet);
			const preludeName = fence.options.get("prelude");
			if (typeof preludeName === "string") {
				const { text, path } = prelude(preludeName);
				append(snippet, text, path, 1);
			}
		} else if (fence.options.has("prelude")) {
			throw new DocsError(
				`${relative(REPO, fence.file)}:${fence.line - 1}: set prelude on the first block of group "${group}"`,
			);
		}
		append(snippet, fence.body, fence.file, fence.line);
	}
	for (const snippet of snippets) snippet.text += "export {};\n";
	return snippets;
}

// Exercise the same compiler and source mapping on intentionally invalid examples.
export function checkExamples(text: string, page?: string): string[] {
	const directory = mkdtempSync(join(SCRIPTS_DOCS, ".readme-test-"));
	try {
		prepareOutput(directory);
		return typeCheck(
			page ? snippetsOf(fencesOf(page, text), directory) : [readmeSnippet(text, directory)],
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function locate(snippets: readonly Snippet[], file: string, line: number): string {
	const snippet = snippets.find((candidate) => candidate.path === file);
	const segment = snippet?.segments.find(
		(candidate) => line >= candidate.start && line < candidate.start + candidate.lines,
	);
	if (!segment) return `${relative(REPO, file)}:${line + 1}`;
	return `${relative(REPO, segment.source)}:${segment.sourceLine + line - segment.start}`;
}

function typeCheck(snippets: readonly Snippet[]): string[] {
	for (const snippet of snippets) {
		mkdirSync(dirname(snippet.path), { recursive: true });
		writeFileSync(snippet.path, snippet.text);
	}
	const program = ts.createProgram(
		snippets.map((snippet) => snippet.path),
		COMPILER_OPTIONS,
	);
	return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
		const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
		if (!diagnostic.file || diagnostic.start === undefined) return message;
		const { line } = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
		return `${locate(snippets, diagnostic.file.fileName, line)}: ${message}`;
	});
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });

/** A declaration's text without comments, layout, or `export` and `declare`. */
function normalized(statement: ts.Statement, source: ts.SourceFile): string {
	return printer
		.printNode(ts.EmitHint.Unspecified, statement, source)
		.replace(/^export\s+(default\s+)?/, "")
		.replace(/^declare\s+/, "")
		.replace(/\s+/g, " ")
		.replace(/\s*([(){}[\];:,<>|&=?])\s*/g, "$1")
		.trim();
}

function declaredNames(statement: ts.Statement): string[] {
	if (ts.isVariableStatement(statement))
		return statement.declarationList.declarations.flatMap((declaration) =>
			ts.isIdentifier(declaration.name) ? [declaration.name.text] : [],
		);
	if (
		(ts.isFunctionDeclaration(statement) ||
			ts.isClassDeclaration(statement) ||
			ts.isInterfaceDeclaration(statement) ||
			ts.isTypeAliasDeclaration(statement) ||
			ts.isEnumDeclaration(statement)) &&
		statement.name
	)
		return [statement.name.text];
	return [];
}

function parseDeclarations(fileName: string, text: string): ts.SourceFile {
	return ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function resolveModule(name: string): string {
	const containing = join(OUT, "__resolve.ts");
	const resolved = ts.resolveModuleName(name, containing, COMPILER_OPTIONS, ts.sys).resolvedModule;
	if (!resolved) throw new DocsError(`cannot resolve module "${name}"`);
	return realpathSync(resolved.resolvedFileName);
}

const declarationCache = new Map<string, Set<string>>();

/** A declaration reduced to its kind and names, for `summary` signature blocks. */
function head(statement: ts.Statement): string {
	const kind = ts.isVariableStatement(statement)
		? statement.declarationList.flags & ts.NodeFlags.Const
			? "const"
			: "let"
		: ts.SyntaxKind[statement.kind];
	return `head:${kind} ${declaredNames(statement).join(",")}`;
}

/** Every declaration in the .d.ts files of the dist directory a module resolves into. */
function declarationsOf(module: string): Set<string> {
	const dist = dirname(resolveModule(module)).replace(/(\/dist)(\/.*)?$/, "$1");
	const cached = declarationCache.get(dist);
	if (cached) return cached;
	const declarations = new Set<string>();
	for (const file of walk(dist, ".d.ts")) {
		const source = parseDeclarations(file, readFileSync(file, "utf8"));
		for (const statement of source.statements) {
			declarations.add(normalized(statement, source));
			declarations.add(head(statement));
		}
	}
	declarationCache.set(dist, declarations);
	return declarations;
}

function checkSignatures(fences: readonly Fence[]): {
	errors: string[];
	names: Map<string, Set<string>>;
} {
	const errors: string[] = [];
	const names = new Map<string, Set<string>>();
	for (const fence of fences) {
		const module = fence.options.get("api");
		if (module === undefined) continue;
		const where = `${relative(REPO, fence.file)}:${fence.line}`;
		if (typeof module !== "string") {
			errors.push(`${where}: api= needs a module name`);
			continue;
		}
		const known = declarationsOf(module);
		const source = parseDeclarations(`${fence.file}.d.ts`, fence.body);
		const pageNames = names.get(fence.file) ?? new Set<string>();
		names.set(fence.file, pageNames);
		for (const statement of source.statements) {
			const line = source.getLineAndCharacterOfPosition(statement.getStart(source)).line;
			for (const name of declaredNames(statement)) pageNames.add(name);
			const expected = fence.options.has("summary")
				? head(statement)
				: normalized(statement, source);
			if (!known.has(expected))
				errors.push(
					`${relative(REPO, fence.file)}:${fence.line + line}: this declaration is not in the built declarations of ${module}: ${normalized(statement, source).slice(0, 160)}`,
				);
		}
		for (const diagnostic of (source as unknown as { parseDiagnostics?: ts.Diagnostic[] })
			.parseDiagnostics ?? [])
			errors.push(`${where}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
	}
	return { errors, names };
}

interface ExportInfo {
	readonly name: string;
	/** True when the declaration lives in the module's own package rather than being re-exported. */
	readonly own: boolean;
	readonly declarations: readonly ts.Declaration[];
}

function exportsOf(modules: readonly string[]): Map<string, ExportInfo[]> {
	const probe = join(OUT, "__exports.ts");
	const imports = modules
		.map((module, index) => `import * as m${index} from ${JSON.stringify(module)};`)
		.join("\n");
	writeFileSync(
		probe,
		`${imports}\nexport { ${modules.map((_, index) => `m${index}`).join(", ")} };\n`,
	);
	const program = ts.createProgram([probe], COMPILER_OPTIONS);
	const checker = program.getTypeChecker();
	const source = program.getSourceFile(probe);
	if (!source) throw new DocsError("cannot read the export probe");
	const result = new Map<string, ExportInfo[]>();
	modules.forEach((module, index) => {
		const statement = source.statements[index];
		if (!statement || !ts.isImportDeclaration(statement))
			throw new DocsError(`cannot probe ${module}`);
		const symbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
		if (!symbol) throw new DocsError(`cannot resolve the exports of ${module}`);
		const root = dirname(resolveModule(module)).replace(/(\/dist)(\/.*)?$/, "$1");
		result.set(
			module,
			checker.getExportsOfModule(symbol).map((exported) => {
				const target =
					exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
				const declarations = target.declarations ?? [];
				const own = declarations.some((declaration) =>
					realpathSync(declaration.getSourceFile().fileName).startsWith(root + sep),
				);
				return { name: exported.name, own, declarations };
			}),
		);
	});
	return result;
}

function checkCoverage(signatureNames: Map<string, Set<string>>): string[] {
	const errors: string[] = [];
	const exported = exportsOf(ENTRY_POINTS.map((entry) => entry.module));
	for (const entry of ENTRY_POINTS) {
		const pages = [entry.page, ...(entry.parts ?? [])];
		const missing = pages.filter((page) => !existsSync(join(CONTENT, page)));
		if (missing.length > 0) {
			for (const page of missing)
				errors.push(`${entry.module}: its API page content/docs/${page} does not exist`);
			continue;
		}
		const headings = new Set<string>();
		const signed = new Set<string>();
		for (const page of pages) {
			const path = join(CONTENT, page);
			for (const heading of headingsOf(readFileSync(path, "utf8"))) headings.add(heading);
			for (const name of signatureNames.get(path) ?? []) signed.add(name);
		}
		for (const info of exported.get(entry.module) ?? []) {
			if (!headings.has(info.name))
				errors.push(
					`content/docs/${entry.page}: no heading for ${entry.module} export ${info.name}`,
				);
			if (info.own && !signed.has(info.name))
				errors.push(
					`content/docs/${entry.page}: no api="${entry.module}" signature block declares ${info.name}`,
				);
		}
	}
	return errors;
}

function printModule(module: string): void {
	const exported = exportsOf([module]).get(module) ?? [];
	for (const info of exported) {
		console.log(`### \`${info.name}\`\n`);
		const statements = new Set<ts.Node>();
		for (const declaration of info.declarations) {
			let node: ts.Node = declaration;
			while (node.parent && !ts.isSourceFile(node.parent)) node = node.parent;
			statements.add(node);
		}
		const text = [...statements]
			.map((statement) =>
				printer
					.printNode(ts.EmitHint.Unspecified, statement, statement.getSourceFile())
					.replace(/^export\s+/, "")
					.replace(/^declare\s+/, "")
					.replaceAll("    ", "  "),
			)
			.join("\n");
		console.log(`\`\`\`ts api="${module}"\n${text}\n\`\`\`\n`);
	}
}

function main(argv: readonly string[]): number {
	try {
		rmSync(OUT, { recursive: true, force: true });
		prepareOutput();
		const printIndex = argv.indexOf("--print");
		if (printIndex !== -1) {
			const module = argv[printIndex + 1];
			if (!module) throw new DocsError("--print needs a module name");
			printModule(module);
			return 0;
		}
		const pages = walk(CONTENT, ".mdx");
		const fences = pages.flatMap((page) => fencesOf(page, readFileSync(page, "utf8")));
		const errors: string[] = checkEntryPointList((location) =>
			JSON.parse(readFileSync(join(REPO, location, "package.json"), "utf8")),
		);
		for (const fence of fences)
			if (fence.lang === "json")
				try {
					JSON.parse(fence.body);
				} catch (error) {
					errors.push(`${relative(REPO, fence.file)}:${fence.line}: ${String(error)}`);
				}
		const snippets = [
			...snippetsOf(fences),
			readmeSnippet(readFileSync(join(REPO, "README.md"), "utf8")),
		];
		errors.push(...typeCheck(snippets));
		const signatures = checkSignatures(fences);
		errors.push(...signatures.errors);
		errors.push(...checkCoverage(signatures.names));
		const skipped = fences.filter((fence) => fence.options.has("no-check")).length;
		const apis = fences.filter((fence) => fence.options.has("api")).length;
		if (errors.length > 0) {
			for (const error of errors) console.error(error);
			console.error(`\n${errors.length} problem(s) in the docs code.`);
			return 1;
		}
		console.log(
			`Docs code OK: ${snippets.length} snippet module(s) type-checked, ${apis} signature block(s) matched, ${ENTRY_POINTS.length} entry points covered, ${skipped} block(s) marked no-check.`,
		);
		return 0;
	} catch (error) {
		if (error instanceof DocsError) {
			console.error(error.message);
			return 1;
		}
		throw error;
	}
}

// Imported by the unit tests for checkEntryPointList, so run only as a script.
if (import.meta.main) process.exit(main(process.argv.slice(2)));
