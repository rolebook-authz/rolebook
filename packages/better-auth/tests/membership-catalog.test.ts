import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
/**
 * The 1B.2c physical family catalog planner (internal): exact canonical storage and envelope
 * strings written out independently, parity with both installed Sharing adapters (PostgreSQL by
 * its generated migration text, SQLite by applying its real migrations to in-memory databases and
 * reading back the catalog and registrations), all three prefix boundaries against the full
 * generators, both tenancy modes and dialects, split PostgreSQL namespaces, defaults and
 * overrides, order invariance, deep immutability, capture refusals (proxies, accessors, symbols,
 * unknown fields, sparse or duplicate lists), collisions, unsupported features, and that no
 * callback runs. Every database here is in memory.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as sharingPostgres from "@rolebook/sharing-postgres";
import * as sharingSqlite from "@rolebook/sharing-sqlite";
import ts from "typescript-v6";
import { RolebookConfigurationError } from "../src/errors.js";
import * as bindingConfigModule from "../src/membership-binding-config.js";
import { ledgerRelations } from "../src/membership-binding-config.js";
import * as catalogModule from "../src/membership-catalog.js";
import {
	type MembershipPhysicalCatalogPlan,
	planMembershipPhysicalCatalog,
} from "../src/membership-catalog.js";
import { createMembershipEvidenceSource } from "../src/membership-evidence.js";
import { resolveTables } from "../src/tables.js";
import { onRolebookConnection, temporaryDatabasePath } from "./sqlite-second-connection.js";

type Dialect = "postgres" | "sqlite";
type Descriptor = Record<string, unknown>;

let callbackCalls = 0;
/** Present like a kit descriptor's callback; the planner must never call it. */
const resourceFromRow = () => {
	callbackCalls++;
	throw new Error("resourceFromRow must never be invoked by the planner");
};

const LEDGER = { deployment: "rb_deployment", families: "rb_family", bindings: "rb_binding" };

/**
 * A genuine context, built from the real captures independently of the planner: the 1A source
 * (`createMembershipEvidenceSource`) and the ledger relations (`ledgerRelations`), with the
 * binding capture's own default (the Better Auth schema). Unresolved or system schemas are passed
 * through unchanged, so the planner's own refusals stay under test.
 */
function context(
	dialect: Dialect,
	mode: "single" | "membership-table" = "single",
	options: { tenantId?: string; ledgerSchema?: string | null; authSchema?: string } = {},
) {
	const tenancy =
		mode === "single"
			? { mode, tenantId: options.tenantId ?? "acme" }
			: {
					mode,
					membership: {
						...(dialect === "postgres" ? { schema: "org" } : {}),
						table: "member",
						tenant: "organizationId",
						subject: "userId",
						tenure: "id",
					},
				};
	const ledgerSchema = options.ledgerSchema === undefined ? "ledger" : options.ledgerSchema;
	const source = createMembershipEvidenceSource(tenancy, {
		tables: resolveTables(
			dialect === "postgres" ? { schema: options.authSchema ?? "auth" } : undefined,
		),
		dialect,
	}).configuration;
	const schema =
		dialect === "postgres" ? (ledgerSchema ?? source.user.schema ?? undefined) : undefined;
	const relations = ledgerRelations(LEDGER, schema, dialect, "binding.ledger");
	return { source, ledger: Object.freeze({ schema, ...relations }) };
}

function pg(type: string, extra: Descriptor = {}): Descriptor {
	return {
		resourceType: type,
		table: ["app", `${type}s`],
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow,
		...extra,
	};
}

function sq(type: string, extra: Descriptor = {}): Descriptor {
	return {
		resourceType: type,
		table: `${type}s`,
		tenantColumn: "tenant_id",
		idColumn: "id",
		resourceVersionColumn: "version",
		sharingTablePrefix: type,
		resourceFromRow,
		...extra,
	};
}

function pgOptions(descriptors: Record<string, Descriptor>, extra: Record<string, unknown> = {}) {
	return {
		resourceTypes: Object.keys(descriptors),
		descriptors,
		sharingSchema: "rolebook",
		...extra,
	};
}

function sqOptions(descriptors: Record<string, Descriptor>, extra: Record<string, unknown> = {}) {
	return { resourceTypes: Object.keys(descriptors), descriptors, ...extra };
}

function pgPlan(descriptors: Record<string, Descriptor>, extra: Record<string, unknown> = {}) {
	return planMembershipPhysicalCatalog(pgOptions(descriptors, extra), context("postgres"));
}

function sqPlan(descriptors: Record<string, Descriptor>, extra: Record<string, unknown> = {}) {
	return planMembershipPhysicalCatalog(sqOptions(descriptors, extra), context("sqlite"));
}

function refused(run: () => unknown, message: RegExp): void {
	let thrown: unknown;
	try {
		run();
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(RolebookConfigurationError);
	expect((thrown as RolebookConfigurationError).code).toBe("INVALID_OPTIONS");
	expect((thrown as Error).message).toMatch(message);
}

function generatorAccepts(run: () => unknown): boolean {
	try {
		run();
		return true;
	} catch {
		return false;
	}
}

function deeplyFrozen(value: unknown, path = "plan"): void {
	if (typeof value !== "object" || value === null) return;
	if (!Object.isFrozen(value)) throw new Error(`${path} is not frozen`);
	for (const [key, child] of Object.entries(value)) deeplyFrozen(child, `${path}.${key}`);
}

const EXTENSIONS =
	'{"accessChangeDelivery":null,"approvals":null,"delegation":null,"governance":null,"policyStore":null,"protectedWrites":null,"teams":null}';

/** The name of `x.name` or `x["name"]`, else undefined. */
function memberName(node: ts.Expression): string | undefined {
	if (ts.isPropertyAccessExpression(node)) return node.name.text;
	if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
		return node.argumentExpression.text;
	}
	return undefined;
}

/** `import(…)`, `require(…)`, `require.resolve(…)` and `import.meta.require(…)`, in any spelling. */
function isLoaderCall(node: ts.CallExpression): boolean {
	let callee: ts.Expression = node.expression;
	while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
	if (callee.kind === ts.SyntaxKind.ImportKeyword) return true;
	if (ts.isIdentifier(callee)) return callee.text === "require";
	if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return false;
	const target = callee.expression;
	if (ts.isIdentifier(target) && target.text === "require") return true;
	return (
		ts.isMetaProperty(target) &&
		target.keywordToken === ts.SyntaxKind.ImportKeyword &&
		memberName(callee) === "require"
	);
}

/** A non-empty named list whose every entry carries `type`: the build elides it like `import type`. */
function allInlineTypes(list: ts.NamedImports | ts.NamedExports): boolean {
	return list.elements.length > 0 && list.elements.every((element) => element.isTypeOnly);
}

/**
 * One module's runtime edges, from TypeScript's syntax tree rather than text, so comments and
 * strings never count. Static imports and re-exports are edges unless the declaration is
 * `import type` or `export type`, or has only a named list of inline `{ type T }` entries and no
 * default import. Mixed, default-plus-inline-type, namespace, side-effect and empty `{}` lists stay
 * edges. A type such as `import("x").T` or `typeof import("x")` parses as an import type, not a
 * call. Every dynamic loader call, and `import x = require(…)`, is reported with its line. A
 * loader whose first argument is a string or plain template literal, through any parentheses, also
 * records that literal as a target; any other loader is also recorded as computed. A `.tsx`
 * module is parsed as TSX, so loaders inside JSX are seen.
 */
function scanRuntimeModule(
	file: string,
	text: string,
): { edges: string[]; loaders: string[]; targets: string[]; computed: string[] } {
	const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
	const edges: string[] = [];
	const loaders: string[] = [];
	const targets: string[] = [];
	const computed: string[] = [];
	const report = (node: ts.Node, argument: ts.Expression | undefined) => {
		const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
		const site = `${file}:${line}: ${node.getText(source)}`;
		loaders.push(site);
		let target = argument;
		while (target !== undefined && ts.isParenthesizedExpression(target)) target = target.expression;
		if (target !== undefined && ts.isStringLiteralLike(target)) targets.push(target.text);
		else computed.push(site);
	};
	const edge = (node: ts.Node, specifier: ts.Expression) => {
		if (ts.isStringLiteral(specifier)) edges.push(specifier.text);
		else report(node, undefined);
	};
	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node)) {
			const clause = node.importClause;
			const bindings = clause?.namedBindings;
			const typeOnly =
				clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
				(clause?.name === undefined &&
					bindings !== undefined &&
					ts.isNamedImports(bindings) &&
					allInlineTypes(bindings));
			if (!typeOnly) edge(node, node.moduleSpecifier);
			return;
		}
		if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
			const list = node.exportClause;
			const typeOnly =
				node.isTypeOnly || (list !== undefined && ts.isNamedExports(list) && allInlineTypes(list));
			if (!typeOnly) edge(node, node.moduleSpecifier);
			return;
		}
		if (ts.isImportEqualsDeclaration(node)) {
			const reference = node.moduleReference;
			if (!node.isTypeOnly && ts.isExternalModuleReference(reference))
				report(node, reference.expression);
			return;
		}
		if (ts.isCallExpression(node) && isLoaderCall(node)) report(node, node.arguments[0]);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return { edges, loaders, targets, computed };
}

/** Follows local runtime edges from `entry`, reading each module through `read`. */
function walkRuntimeGraph(entry: string, read: (file: string) => string) {
	const external = new Map<string, Set<string>>();
	const loaders: string[] = [];
	const visited = new Set<string>();
	const pending = [entry];
	while (pending.length > 0) {
		const file = pending.pop() as string;
		if (visited.has(file)) continue;
		visited.add(file);
		const scanned = scanRuntimeModule(file, read(file));
		loaders.push(...scanned.loaders);
		for (const path of scanned.edges) {
			if (path.startsWith(".")) {
				pending.push(join(file, "..", path).replace(/\.js$/, ".ts"));
				continue;
			}
			const importers = external.get(path) ?? new Set<string>();
			importers.add(file);
			external.set(path, importers);
		}
	}
	return { external, loaders, visited };
}

/** Walks an in-memory module map; a missing module throws, so a stray edge is visible. */
function walkFixture(files: Record<string, string>, entry = "entry.ts") {
	return walkRuntimeGraph(entry, (file) => {
		const text = files[file];
		if (text === undefined) throw new Error(`fixture has no ${file}`);
		return text;
	});
}

/** The catalog with `.js`, `.ts` or no extension, and any membership module, as before. */
const CATALOG_SPECIFIER = /\/membership-catalog(?:\.[jt]s)?$/;
const MEMBERSHIP_SPECIFIER = /\/membership-/;

/**
 * Who loads the catalog, and which non-membership module loads any membership module, by a static
 * edge or a literal loader target, plus every computed loader site. Each module is scanned alone:
 * no resolution, and no value is followed into a computed call.
 */
function scanInbound(files: readonly string[], read: (file: string) => string) {
	const importers: string[] = [];
	const outsideMembership: string[] = [];
	const computed: string[] = [];
	for (const file of files) {
		if (!/\.tsx?$/.test(file) || file === "membership-catalog.ts") continue;
		const scanned = scanRuntimeModule(file, read(file));
		const paths = [...scanned.edges, ...scanned.targets];
		if (paths.some((path) => CATALOG_SPECIFIER.test(path))) importers.push(file);
		// Track the private composition modules that may load membership code.
		if (!file.startsWith("membership-") && paths.some((path) => MEMBERSHIP_SPECIFIER.test(path)))
			outsideMembership.push(file);
		computed.push(...scanned.computed);
	}
	return { importers: importers.sort(), outsideMembership: outsideMembership.sort(), computed };
}

/**
 * The audit reader's index. The plan leaves it out: it only makes reads faster, and adapters from
 * before it do not create it, so a kit must not require it.
 */
const OPTIONAL_INDEX = "_rolebook_audit_time_idx";

describe("public entry reachability", () => {
	const src = join(import.meta.dir, "..", "src");
	// The walker maps `.js` to `.ts`; a React module may be `.tsx` on disk.
	const read = (file: string) => {
		const tsx = file.replace(/\.ts$/, ".tsx");
		return readFileSync(join(src, existsSync(join(src, file)) ? file : tsx), "utf8");
	};
	const PUBLIC_ENTRIES = [
		"index.ts",
		"postgres.ts",
		"sqlite.ts",
		"drizzle.ts",
		"prisma.ts",
		"core.ts",
		"client/index.ts",
		"react/index.ts",
	];

	test.each(PUBLIC_ENTRIES)("%s reaches no tenancy runtime and no membership module", (entry) => {
		const { visited } = walkRuntimeGraph(entry, read);
		const reached = [...visited];
		expect(reached).not.toContain("tenancy-runtime.ts");
		expect(reached.filter((file) => /(^|\/)membership-/.test(file))).toEqual([]);
	});

	test("the bound kit registry and its contract load no membership module", () => {
		for (const entry of ["tenancy-kit.ts", "tenancy-contract.ts"]) {
			const { visited } = walkRuntimeGraph(entry, read);
			expect([...visited].filter((file) => /(^|\/)membership-/.test(file))).toEqual([]);
			expect([...visited]).not.toContain("tenancy-runtime.ts");
		}
	});

	test("the composition root does reach the membership runtime", () => {
		const { visited } = walkRuntimeGraph("tenancy-runtime.ts", read);
		expect([...visited]).toContain("membership-runtime.ts");
	});
});

describe("module surface", () => {
	test("exports exactly the planner and its constants", () => {
		expect(Object.keys(catalogModule).sort()).toEqual([
			"DEFAULT_CONTROL_PREFIX",
			"DEFAULT_SHARING_REVISION_COLUMN",
			"MAX_BINDING_FAMILIES",
			"MAX_POSTGRES_CONTROL_PREFIX",
			"MAX_SHARING_TABLE_PREFIX",
			"MAX_SQLITE_CONTROL_PREFIX",
			"planMembershipPhysicalCatalog",
		]);
		expect(catalogModule.DEFAULT_CONTROL_PREFIX).toBe("rolebook_control");
		expect(catalogModule.DEFAULT_SHARING_REVISION_COLUMN).toBe("rolebook_sharing_revision");
		expect(catalogModule.MAX_SHARING_TABLE_PREFIX).toBe(30);
		expect(catalogModule.MAX_POSTGRES_CONTROL_PREFIX).toBe(23);
		expect(catalogModule.MAX_SQLITE_CONTROL_PREFIX).toBe(26);
		// The family limit is defined here once; the binding capture re-exports the same binding.
		expect(catalogModule.MAX_BINDING_FAMILIES).toBe(64);
		expect(bindingConfigModule.MAX_BINDING_FAMILIES).toBe(catalogModule.MAX_BINDING_FAMILIES);
		expect(Object.keys(bindingConfigModule).sort()).toEqual([
			"MAX_BINDING_FAMILIES",
			"captureBinding",
			"elements",
			"ledgerRelations",
		]);
	});

	test("is internal, with the binding capture as its one runtime importer", () => {
		const src = join(import.meta.dir, "..", "src");
		const { importers, outsideMembership, computed } = scanInbound(
			readdirSync(src, { recursive: true }) as string[],
			(file) => readFileSync(join(src, file), "utf8"),
		);
		expect(importers).toEqual(["membership-binding-config.ts"]);
		// Only the private composition root and its lifecycle implementation load membership code.
		expect(outsideMembership).toEqual(["tenancy-lifecycle.ts", "tenancy-runtime.ts"]);
		const lifecycle = scanRuntimeModule(
			"tenancy-lifecycle.ts",
			readFileSync(join(src, "tenancy-lifecycle.ts"), "utf8"),
		);
		expect(
			[
				...new Set(
					[...lifecycle.edges, ...lifecycle.targets].filter((path) =>
						MEMBERSHIP_SPECIFIER.test(path),
					),
				),
			].sort(),
		).toEqual([
			"./membership-lifecycle-authority.js",
			"./membership-lifecycle-plan.js",
			"./membership-reconciliation-layout.js",
			"./membership-runtime.js",
		]);
		// The one computed loader keeps the Teams peer optional; a new one must be looked at here.
		expect(computed.map((site) => site.replace(/:\d+:/, ":"))).toEqual([
			"optional-teams.ts: import(specifier)",
		]);
		// The binding facade names the planner's option type only: an edge the build elides.
		const facade = readFileSync(join(src, "membership-binding.ts"), "utf8");
		expect(facade).toContain(
			'import type { MembershipCatalogOptions } from "./membership-catalog.js";',
		);
		const manifest = JSON.parse(readFileSync(join(src, "..", "package.json"), "utf8"));
		expect(JSON.stringify(manifest.exports)).not.toContain("catalog");
		expect(JSON.stringify(manifest.exports)).not.toContain("membership");
	});

	test("its transitive runtime graph loads only @rolebook/core, top-level @rolebook/sharing and two builtins", () => {
		const src = join(import.meta.dir, "..", "src");
		const { external, loaders, visited } = walkRuntimeGraph("membership-catalog.ts", (file) =>
			readFileSync(join(src, file), "utf8"),
		);
		// No dynamic import or require anywhere in the graph: every load is a static edge above.
		expect(loaders).toEqual([]);
		// No edge back to the binding capture, which imports this module.
		expect([...visited].sort()).toEqual([
			"errors.ts",
			"membership-catalog.ts",
			"membership-evidence.ts",
			"tables.ts",
		]);
		expect(visited.has("membership-binding-config.ts")).toBe(false);
		expect([...external.keys()].sort()).toEqual([
			"@rolebook/core",
			"@rolebook/sharing",
			"node:buffer",
			"node:util",
		]);
		// Positive control: the existing Sharing-server dependency, reached only through the error
		// identity and the evidence module, never from the planner itself.
		expect([...(external.get("@rolebook/sharing") ?? [])].sort()).toEqual([
			"errors.ts",
			"membership-evidence.ts",
		]);
		expect(visited.has("errors.ts")).toBe(true);
		// Evidence references the directory module only for types. Either type-only spelling works.
		expect(readFileSync(join(src, "membership-evidence.ts"), "utf8")).toContain("./directory.js");
		expect(visited.has("directory.ts")).toBe(false);
		// Every optional peer but top-level Sharing stays out of the graph; no Sharing subpath either.
		const manifest = JSON.parse(readFileSync(join(src, "..", "package.json"), "utf8"));
		const optional = Object.keys(manifest.peerDependenciesMeta).filter(
			(name) => manifest.peerDependenciesMeta[name].optional === true,
		);
		expect(optional).toContain("@rolebook/sharing-postgres");
		expect(optional).toContain("@rolebook/sharing-sqlite");
		for (const path of external.keys()) {
			expect(path.startsWith("@rolebook/sharing/")).toBe(false);
			if (path !== "@rolebook/sharing") expect(optional).not.toContain(path);
		}
	});
});

describe("the combined catalog inspection's runtime graph", () => {
	const NEW = [
		"membership-catalog-inspection-checks.ts",
		"membership-catalog-inspection.ts",
		"membership-catalog-inventory.ts",
		"membership-catalog-seeds.ts",
		"membership-catalog-state.ts",
		"membership-inspection-postgres-reads.ts",
	];

	test("reaches every new module statically, loads no optional peer, and names the catalog only through the binding capture", () => {
		const src = join(import.meta.dir, "..", "src");
		const read = (file: string) => readFileSync(join(src, file), "utf8");
		const { external, loaders, visited } = walkRuntimeGraph(
			"membership-catalog-inspection.ts",
			read,
		);
		// The façade's graph is the runtime's: every new module, each through static edges only.
		expect(loaders).toEqual([]);
		for (const file of NEW) expect([file, visited.has(file)]).toEqual([file, true]);
		expect(visited.has("membership-runtime.ts")).toBe(true);
		expect(visited.has("membership-inspection-postgres-identity.ts")).toBe(true);
		const runtime = walkRuntimeGraph("membership-runtime.ts", read);
		// The runtime names the façade for its interface type alone.
		expect(runtime.visited.has("membership-catalog-inspection.ts")).toBe(false);
		expect([...visited].sort()).toEqual(
			[...runtime.visited, "membership-catalog-inspection.ts"].sort(),
		);
		// The planner is reached, but only from the binding capture: the new modules name it for
		// types alone, an edge the build elides.
		expect(visited.has("membership-catalog.ts")).toBe(true);
		const { importers } = scanInbound([...visited], read);
		expect(importers).toEqual(["membership-binding-config.ts"]);
		for (const file of NEW) {
			const { edges, targets } = scanRuntimeModule(file, read(file));
			for (const path of [...edges, ...targets]) {
				expect([file, CATALOG_SPECIFIER.test(path)]).toEqual([file, false]);
				expect([file, path.startsWith("@rolebook/sharing-")]).toEqual([file, false]);
			}
		}
		// Only the error identity of top-level Sharing among the optional peers.
		const manifest = JSON.parse(readFileSync(join(src, "..", "package.json"), "utf8"));
		const optional = Object.keys(manifest.peerDependenciesMeta).filter(
			(name) => manifest.peerDependenciesMeta[name].optional === true,
		);
		for (const path of external.keys()) {
			expect(path.startsWith("@rolebook/sharing/")).toBe(false);
			if (path !== "@rolebook/sharing")
				expect([path, optional.includes(path)]).toEqual([path, false]);
		}
		for (const file of NEW) {
			const importers = [...(external.get("@rolebook/sharing") ?? [])];
			if (read(file).includes('from "@rolebook/sharing"')) expect(importers).toContain(file);
		}
	});
});

describe("the runtime graph helper on in-memory modules", () => {
	const PEER = '"@rolebook/sharing-postgres"';
	const GAPS = ["", " ", "/* lazy */", " // lazy\n ", "/* a */ // b\n"];
	const CALLS = [
		"import",
		"require",
		"require.resolve",
		"require /* c */ .resolve",
		'require["resolve"]',
		"import.meta.require",
		'import.meta["require"]',
		"require?.",
		"(require)",
	];

	test("reports every computed or literal loader call, whatever comments sit before its arguments", () => {
		for (const call of CALLS) {
			for (const gap of GAPS) {
				for (const argument of ["name", PEER]) {
					const text = `export const load = (name: string) => ${call}${gap}(${argument});\n`;
					const { external, loaders } = walkFixture({ "entry.ts": text });
					expect({ text, loaders: loaders.length }).toEqual({ text, loaders: 1 });
					expect(external.size).toBe(0);
				}
			}
		}
		const { loaders } = walkFixture({ "entry.ts": `import pg = require(${PEER});\nvoid pg;\n` });
		expect(loaders).toEqual([`entry.ts:1: import pg = require(${PEER});`]);
	});

	test("type-only syntax, comments, strings and other require members are not loaders or edges", () => {
		const text = [
			`import type { PostgresResourceDescriptor } from ${PEER};`,
			`import type * as Pg from ${PEER};`,
			`import type Legacy = require(${PEER});`,
			'export type { QueryExecutor } from "./directory.js";',
			`export type * from ${PEER};`,
			`type Inline = import(${PEER}).PostgresResourceDescriptor;`,
			`type Whole = typeof import(${PEER});`,
			`interface Loader { require(name: string): void; load: typeof import(${PEER}) }`,
			`export const typed = (value: unknown) => value as import(${PEER}).PostgresResourceDescriptor;`,
			"// import(name), require(name), require.resolve(name), import.meta.require(name)",
			"/* import(name) require(name) */",
			'export const strings = ["import(name)", "require(name)", `import.meta.require(name)`];',
			'export const member = (box: { require(name: string): string }) => box.require("x");',
			"export const method = { require(name: string) { return name; } };",
			"export type Unused = [Pg.PostgresResourceDescriptor, Legacy.PostgresResourceDescriptor, Inline, Whole, Loader];",
		].join("\n");
		expect(walkFixture({ "entry.ts": text })).toEqual({
			external: new Map(),
			loaders: [],
			visited: new Set(["entry.ts"]),
		});
	});

	test("follows side-effect, mixed and re-export edges, and skips type-only ones", () => {
		const { external, loaders, visited } = walkFixture({
			"entry.ts": [
				'import "./side-effect.js";',
				'import first, { type Shape, second } from "./mixed.js";',
				'import { type OnlyInline, type AlsoInline } from "./inline-type.js";',
				'export { type InlineExport } from "./inline-type-export.js";',
				'import fallback, { type Fallback } from "./default-inline.js";',
				'import * as ns from "./namespace.js";',
				'import {} from "./empty.js";',
				'export {} from "./empty-export.js";',
				'export { type ReShape, reValue } from "./mixed-export.js";',
				'import type { Skipped } from "./type-only.js";',
				'export type { AlsoSkipped } from "./type-only-export.js";',
				'type Erased = import("./erased.js").Erased;',
				'export * from "./lib/star.js";',
				'export { named } from "./named.js";',
				'export * as space from "./space.js";',
				"export const values = [first, second, fallback, ns];",
				"export type Types = [Shape, OnlyInline, AlsoInline, Fallback, Skipped, Erased];",
			].join("\n"),
			"side-effect.ts": 'import { Buffer } from "node:buffer";\nvoid Buffer;\n',
			"mixed.ts": "export default 1;\nexport const second = 2;\nexport type Shape = number;\n",
			"default-inline.ts": "export default 1;\nexport type Fallback = number;\n",
			"namespace.ts": "export const value = 1;\n",
			"empty.ts": "export {};\n",
			"empty-export.ts": "export {};\n",
			"mixed-export.ts": "export const reValue = 1;\nexport type ReShape = number;\n",
			"lib/star.ts": 'export { deep } from "../deep.js";\n',
			"deep.ts":
				'import { canonicalValueJson } from "@rolebook/core";\nexport const deep = canonicalValueJson;\n',
			"named.ts": "export const named = 1;\n",
			"space.ts": 'export * from "@rolebook/sharing";\n',
			// Never read: walkFixture throws on a module it was not given.
			"type-only.ts": "throw new Error('type-only.ts must not be followed');\n",
		});
		expect(loaders).toEqual([]);
		expect([...visited].sort()).toEqual([
			"deep.ts",
			"default-inline.ts",
			"empty-export.ts",
			"empty.ts",
			"entry.ts",
			"lib/star.ts",
			"mixed-export.ts",
			"mixed.ts",
			"named.ts",
			"namespace.ts",
			"side-effect.ts",
			"space.ts",
		]);
		expect(Object.fromEntries([...external].map(([path, from]) => [path, [...from]]))).toEqual({
			"@rolebook/core": ["deep.ts"],
			"@rolebook/sharing": ["space.ts"],
			"node:buffer": ["side-effect.ts"],
		});
	});

	test("finds a commented computed import or require two static edges below the entry", () => {
		for (const call of ["import /* lazy */ (name)", "require // lazy\n (name)"]) {
			const { loaders, visited } = walkFixture({
				"entry.ts": 'export { helper } from "./helper.js";\n',
				"helper.ts": 'import "./deep/loader.js";\nexport const helper = 1;\n',
				"deep/loader.ts": `export const load = (name: string) => ${call};\n`,
			});
			expect([...visited].sort()).toEqual(["deep/loader.ts", "entry.ts", "helper.ts"]);
			expect(loaders).toEqual([`deep/loader.ts:1: ${call}`]);
		}
	});

	const inbound = (files: Record<string, string>) =>
		scanInbound(Object.keys(files), (file) => files[file] as string);
	const CONFIG = 'import { planMembershipPhysicalCatalog } from "./membership-catalog.js";\n';

	test("a public entry that imports the catalog dynamically is an importer from outside", () => {
		expect(
			inbound({
				"membership-binding-config.ts": CONFIG,
				"index.ts": 'export const load = () => import("./membership-catalog.js");\n',
			}),
		).toEqual({
			importers: ["index.ts", "membership-binding-config.ts"],
			outsideMembership: ["index.ts"],
			computed: [],
		});
	});

	test("sees every literal loader target, and records every computed loader without a target", () => {
		const targets = [
			'"./membership-catalog.js"',
			"'./membership-catalog'",
			"`./membership-catalog.ts`",
			'("./membership-catalog.js")',
			'(/* c */ ("../membership-catalog"))',
		];
		for (const call of CALLS) {
			for (const gap of GAPS) {
				for (const target of targets) {
					const text = `export const load = () => ${call}${gap}(${target});\n`;
					expect({ text, ...inbound({ "index.ts": text }) }).toEqual({
						text,
						importers: ["index.ts"],
						outsideMembership: ["index.ts"],
						computed: [],
					});
				}
				const computedArguments = [
					"name",
					"(name)",
					`\`./membership-\${name}.js\``,
					'"./membership-" + name',
				];
				for (const argument of computedArguments) {
					const loader = `${call}${gap}(${argument})`;
					const text = `export const load = (name: string) => ${loader};\n`;
					expect({ text, ...inbound({ "index.ts": text }) }).toEqual({
						text,
						importers: [],
						outsideMembership: [],
						computed: [`index.ts:1: ${loader}`],
					});
				}
			}
		}
		for (const target of ['"./membership-catalog.js"', '"./membership-catalog"']) {
			const text = `import catalog = require(${target});\nvoid catalog;\n`;
			expect({ text, ...inbound({ "index.ts": text }) }).toEqual({
				text,
				importers: ["index.ts"],
				outsideMembership: ["index.ts"],
				computed: [],
			});
		}
	});

	test("another membership module may load the catalog; no other module may load any membership module", () => {
		expect(
			inbound({
				"membership-binding-config.ts": CONFIG,
				"membership-runtime.ts": 'export const plan = () => import("./membership-catalog.js");\n',
				"index.ts": 'export const bind = () => require("./membership-binding");\n',
				"lib/helper.ts": 'import "../membership-evidence.ts";\n',
			}),
		).toEqual({
			importers: ["membership-binding-config.ts", "membership-runtime.ts"],
			outsideMembership: ["index.ts", "lib/helper.ts"],
			computed: [],
		});
	});

	test("a .tsx module is parsed as TSX, so loaders inside JSX count", () => {
		const text = [
			'export const Panel = () => <div>{import("../membership-catalog.js")}</div>;',
			'export const Bound = () => <Provider value={require("../membership-runtime.js")} />;',
			"export const Lazy = (name: string) => <Suspense>{import(name)}</Suspense>;",
		].join("\n");
		expect(inbound({ "react/panel.tsx": text })).toEqual({
			importers: ["react/panel.tsx"],
			outsideMembership: ["react/panel.tsx"],
			computed: ["react/panel.tsx:3: import(name)"],
		});
	});

	test("types, comments, strings, other require members and unrelated literal loaders are ignored", () => {
		const text = [
			'import type { MembershipCatalogOptions } from "./membership-catalog.js";',
			'export type { MembershipBindingOptions } from "./membership-binding.js";',
			'import type Legacy = require("./membership-catalog.js");',
			'type Inline = import("./membership-catalog.js").MembershipCatalogOptions;',
			'type Whole = typeof import("./membership-runtime.js");',
			'// import("./membership-catalog.js"), require("./membership-binding.js")',
			'/* require.resolve("./membership-catalog") */',
			'export const strings = ["./membership-catalog.js", `./membership-binding.js`, "import(\'./membership-catalog.js\')"];',
			'export const member = (box: { require(name: string): string }) => box.require("./membership-catalog.js");',
			'export const peers = () => [import("@rolebook/sharing-postgres"), require.resolve("@prisma/adapter-pg"), import("./directory.js")];',
			"export type Unused = [MembershipCatalogOptions, Legacy.Options, Inline, Whole];",
		].join("\n");
		const teams = [
			'export const load = () => import("@rolebook/teams");',
			"export const importOptional = (specifier: string) => import(specifier);",
		].join("\n");
		expect(inbound({ "index.ts": text, "optional-teams.ts": teams })).toEqual({
			importers: [],
			outsideMembership: [],
			computed: ["optional-teams.ts:2: import(specifier)"],
		});
	});
});

describe("canonical metadata (independently written strings)", () => {
	test("PostgreSQL: two families, split resource schemas, overrides and one explicit profile", () => {
		const plan = pgPlan({
			project: pg("project", { hierarchyControl: { schema: "control", prefix: "hc" } }),
			document: pg("document", {
				table: "docs.documents",
				resourceSqlType: "uuid",
				sharingRevisionColumn: "sharing_rev",
				sharingTablePrefix: "doc",
				hierarchyControl: { schema: "control", prefix: "hc" },
			}),
		});
		const project =
			'{"descriptorBinding":"project|app.projects|tenant_id|id|text|text|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"hc","profileId":"[\\"control\\",\\"hc\\"]","schema":"control"},"idColumn":"id","resourceSchema":"app","resourceSqlType":"text","resourceTable":"projects","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":"rolebook","sharingTablePrefix":"project","tenantColumn":"tenant_id","tenantSqlType":"text"}';
		const document =
			'{"descriptorBinding":"document|docs.documents|tenant_id|id|text|uuid|version|sharing_rev","hierarchyControl":{"prefix":"hc","profileId":"[\\"control\\",\\"hc\\"]","schema":"control"},"idColumn":"id","resourceSchema":"docs","resourceSqlType":"uuid","resourceTable":"documents","resourceVersionColumn":"version","sharingRevisionColumn":"sharing_rev","sharingSchema":"rolebook","sharingTablePrefix":"doc","tenantColumn":"tenant_id","tenantSqlType":"text"}';
		expect(plan.families.map((family) => family.family)).toEqual(["document", "project"]);
		expect(plan.families[0]?.expectedStorage).toBe(document);
		expect(plan.families[1]?.expectedStorage).toBe(project);
		expect(plan.expectedCatalog).toBe(
			`{"dialect":"postgres","extensions":${EXTENSIONS},"families":{"document":${document},"project":${project}},"sharingSchema":"rolebook","version":1}`,
		);
		expect(JSON.parse(plan.expectedCatalog)).toEqual(JSON.parse(JSON.stringify(plan.catalog)));
	});

	test("SQLite: defaults, main profile id and null PostgreSQL slots", () => {
		const plan = sqPlan({ project: sq("project") });
		const project =
			'{"descriptorBinding":"project|projects|tenant_id|id|version|rolebook_sharing_revision","hierarchyControl":{"prefix":"rolebook_control","profileId":"[\\"main\\",\\"rolebook_control\\"]","schema":null},"idColumn":"id","resourceSchema":null,"resourceSqlType":null,"resourceTable":"projects","resourceVersionColumn":"version","sharingRevisionColumn":"rolebook_sharing_revision","sharingSchema":null,"sharingTablePrefix":"project","tenantColumn":"tenant_id","tenantSqlType":null}';
		expect(plan.families[0]?.expectedStorage).toBe(project);
		expect(plan.expectedCatalog).toBe(
			`{"dialect":"sqlite","extensions":${EXTENSIONS},"families":{"project":${project}},"sharingSchema":null,"version":1}`,
		);
	});

	test("PostgreSQL defaults: control schema of the qualified resource, rolebook_control prefix", () => {
		const plan = pgPlan({ project: pg("project") });
		expect(plan.control).toMatchObject({
			schema: "app",
			prefix: "rolebook_control",
			profileId: '["app","rolebook_control"]',
		});
		expect(plan.families[0]?.storage.hierarchyControl).toEqual({
			prefix: "rolebook_control",
			profileId: '["app","rolebook_control"]',
			schema: "app",
		});
		expect(plan.families[0]?.storage.descriptorBinding).toBe(
			"project|app.projects|tenant_id|id|text|text|version|rolebook_sharing_revision",
		);
	});

	test("the source JSON is unchanged and these strings are not the old three-field shape", () => {
		const ctx = context("postgres");
		const plan = planMembershipPhysicalCatalog(pgOptions({ project: pg("project") }), ctx);
		expect(JSON.parse(plan.expectedCatalog)).not.toHaveProperty("project");
		expect(JSON.parse(plan.families[0]?.expectedStorage as string)).not.toHaveProperty(
			"tablePrefix",
		);
		expect(Object.isFrozen(ctx.source)).toBe(true);
	});

	test("resource types such as constructor, version and extensions are configured keys only", () => {
		const plan = sqPlan({
			version: sq("version"),
			constructor: sq("constructor"),
			extensions: sq("extensions"),
		});
		expect(plan.families.map((family) => family.family)).toEqual([
			"constructor",
			"extensions",
			"version",
		]);
		const parsed = JSON.parse(plan.expectedCatalog);
		expect(parsed.version).toBe(1);
		expect(Object.keys(parsed.families)).toEqual(["constructor", "extensions", "version"]);
		expect(Object.getPrototypeOf(plan.catalog.families)).toBeNull();
		expect(sqPlan({ project: sq("project") }).catalog.families.constructor).toBeUndefined();
	});
});

describe("PostgreSQL parity with the installed generator", () => {
	const descriptors = {
		alpha: pg("alpha", {
			table: ["appa", "alphas"],
			sharingTablePrefix: "pfa",
			tenantSqlType: "uuid",
			hierarchyControl: { schema: "ctlx", prefix: "ctlx" },
		}),
		beta: pg("beta", {
			table: "appb.betas",
			sharingTablePrefix: "pfb",
			tenantSqlType: "uuid",
			resourceSqlType: "uuid",
			sharingRevisionColumn: "rev",
			hierarchyControl: { schema: "ctlx", prefix: "ctlx" },
		}),
	};
	const plan = planMembershipPhysicalCatalog(
		pgOptions(descriptors, { sharingSchema: "shr" }),
		context("postgres", "membership-table"),
	);

	test("table names, control tables and profile id", () => {
		for (const family of plan.families) {
			const descriptor = descriptors[family.family as "alpha" | "beta"];
			const tables = sharingPostgres.sharingTables(descriptor as never);
			const { binding, ...perFamily } = tables;
			expect(binding).toBe("rolebook_sharing_descriptor_binding");
			expect(
				Object.fromEntries(Object.entries(family.sharing).map(([role, r]) => [role, r.name])),
			).toEqual(perFamily);
			for (const relation of Object.values(family.sharing)) {
				expect(relation.schema).toBe("shr");
				expect(relation.resolvedUnqualified).toBe(true);
			}
		}
		const control = sharingPostgres.hierarchyControlTables({ schema: "ctlx", prefix: "ctlx" });
		expect(plan.control.profileId).toBe(control.profileId);
		expect(
			Object.fromEntries(Object.entries(plan.control.tables).map(([role, r]) => [role, r?.name])),
		).toEqual({ ...control.names });
		expect(Object.keys(plan.control.tables)).toHaveLength(16);
	});

	test("registrations, bindings and possible seeds appear exactly in the generated migration", () => {
		const registrations = plan.registrations;
		if (registrations.dialect !== "postgres") throw new Error("expected PostgreSQL");
		for (const family of plan.families) {
			const descriptor = descriptors[family.family as "alpha" | "beta"];
			const sql = sharingPostgres
				.createResourceSharingMigrations(descriptor as never)
				.map((step) => step.sql)
				.join("\n");
			const { sharingTablePrefix: prefix, descriptorBinding: binding } = family.storage;
			expect(sql).toContain(
				`INSERT INTO "rolebook_sharing_descriptor_binding" (sharing_table_prefix, descriptor_binding)\n  VALUES ('${prefix}', '${binding}')`,
			);
			expect(sql).toMatch(
				new RegExp(
					`SET hierarchy_control_schema = 'ctlx',\\s+hierarchy_control_prefix = 'ctlx', hierarchy_control_profile_id = '\\["ctlx","ctlx"\\]'\\s+WHERE sharing_table_prefix = '${prefix}'`,
				),
			);
			expect(sql).toContain(
				`VALUES ('${prefix}', '${family.family}', '${binding}', resource_namespace, sharing_namespace, '["ctlx","ctlx"]')`,
			);
			expect(sql).toContain(`SELECT '${prefix}_rolebook_audit', system_identifier::text`);
			expect(sql).toContain(
				`VALUES ('["ctlx","ctlx"]', CASE WHEN legacy THEN 'repair_required' ELSE 'unbound' END, NULL, 1)`,
			);
		}
		expect(registrations.descriptorBindings).toEqual(
			plan.families.map((family) => ({
				sharingTablePrefix: family.storage.sharingTablePrefix,
				descriptorBinding: family.storage.descriptorBinding,
				hierarchyControlSchema: "ctlx",
				hierarchyControlPrefix: "ctlx",
				hierarchyControlProfileId: '["ctlx","ctlx"]',
			})),
		);
		expect(registrations.descriptorProfiles).toEqual([
			{
				sharingTablePrefix: "pfa",
				resourceType: "alpha",
				descriptorBinding:
					"alpha|appa.alphas|tenant_id|id|uuid|text|version|rolebook_sharing_revision",
				resourceSchema: "appa",
				sharingSchema: "shr",
				profileId: '["ctlx","ctlx"]',
			},
			{
				sharingTablePrefix: "pfb",
				resourceType: "beta",
				descriptorBinding: "beta|appb.betas|tenant_id|id|uuid|uuid|version|rev",
				resourceSchema: "appb",
				sharingSchema: "shr",
				profileId: '["ctlx","ctlx"]',
			},
		]);
		expect(registrations.accessDeliveryOrigins).toEqual([
			{ auditTable: "pfa_rolebook_audit", epoch: 1 },
			{ auditTable: "pfb_rolebook_audit", epoch: 1 },
		]);
		expect(registrations.tenantKeyCodec).toEqual({
			profileId: '["ctlx","ctlx"]',
			state: "unbound",
			codec: null,
			version: 1,
		});
		expect(registrations).not.toHaveProperty("clusterId");
	});

	test("every named index and trigger is created where the plan says; nothing else is a relation", () => {
		const sql = plan.families
			.map((family) =>
				sharingPostgres
					.createResourceSharingMigrations(descriptors[family.family as "alpha" | "beta"] as never)
					.map((step) => step.sql)
					.join("\n"),
			)
			.join("\n");
		for (const index of plan.indexes) {
			const at = new RegExp(
				`INDEX (?:IF NOT EXISTS )?"?${index.name}"? ON (?:"?${index.schema}"?\\.)?"?${index.table}"?[ (]`,
			);
			expect(sql).toMatch(at);
		}
		// The tenant-resource key lives in the resource schema, the others in the Sharing schema.
		expect(plan.indexes.find((index) => index.name === "pfa_rolebook_owner_resource_key")).toEqual({
			schema: "appa",
			name: "pfa_rolebook_owner_resource_key",
			table: "alphas",
			family: "alpha",
		});
		for (const trigger of plan.triggers)
			expect(sql).toMatch(
				new RegExp(
					`TRIGGER "?${trigger.name}"?\\s[^;]*?\\bON (?:"?\\w+"?\\.)?"?${trigger.table}"?\\s`,
				),
			);
		// Every identifier the generator derives from a prefix is a planned table, index or trigger,
		// or demonstrably a constraint or function (no relation namespace entry).
		const planned = new Set([
			...plan.relations.map((relation) => relation.name),
			...plan.indexes.map((index) => index.name),
			...plan.triggers.map((trigger) => trigger.name),
		]);
		const derived = new Set(sql.match(/\b(?:pfa|pfb|ctlx)_[A-Za-z0-9_]+/g) ?? []);
		const unplanned = ["pfa", "pfb"].map((prefix) => `${prefix}${OPTIONAL_INDEX}`);
		expect(unplanned.every((name) => derived.has(name) && !planned.has(name))).toBe(true);
		const other = [...derived]
			.filter((name) => !planned.has(name) && !unplanned.includes(name))
			.sort();
		for (const name of other)
			expect(sql).toMatch(new RegExp(`(?:CONSTRAINT "?${name}"?|FUNCTION "?ctlx"?\\."?${name}"?)`));
		expect(other).toEqual([
			"ctlx_admission_bootstrap_guard",
			"ctlx_admission_codec_guard",
			"ctlx_admission_issuer_guard",
			"ctlx_binding_profile_guard",
			"ctlx_control_receipt_immutable",
			"ctlx_group_edge_child_fk",
			"ctlx_group_edge_parent_fk",
			"ctlx_hierarchy_link_parent_fk",
			"ctlx_hierarchy_refuse_delete",
			"ctlx_tenant_key_codec_guard",
			"pfa_rolebook_idempotency_resource_fk",
			"pfa_rolebook_invitation_resource_fk",
			"pfa_rolebook_member_resource_fk",
			"pfa_rolebook_owner_resource_fk",
			"pfb_rolebook_idempotency_resource_fk",
			"pfb_rolebook_invitation_resource_fk",
			"pfb_rolebook_member_resource_fk",
			"pfb_rolebook_owner_resource_fk",
		]);
		for (const index of plan.indexes) expect(derived.has(index.name)).toBe(true);
		for (const trigger of plan.triggers)
			expect(derived.has(trigger.name) || trigger.name.startsWith("rolebook_")).toBe(true);
	});
});

describe("SQLite parity with real migrations applied in memory", () => {
	async function applied(descriptors: Record<string, Descriptor>) {
		// A file, so Rolebook's executor can open its own connection to it.
		const db = new Database(temporaryDatabasePath());
		db.exec("PRAGMA foreign_keys = ON");
		for (const descriptor of Object.values(descriptors))
			db.exec(
				`CREATE TABLE "${descriptor.table}" ("${descriptor.tenantColumn}" TEXT NOT NULL, "${descriptor.idColumn}" TEXT NOT NULL, "${descriptor.resourceVersionColumn}" INTEGER NOT NULL)`,
			);
		await onRolebookConnection(db, async (executor) => {
			for (const descriptor of Object.values(descriptors))
				await sharingSqlite.applyResourceSharingMigrations(executor, descriptor as never);
		});
		return db;
	}

	for (const [label, descriptors] of [
		["defaults", { project: sq("project") }],
		[
			"two families, overrides and an explicit mixed-case profile",
			{
				project: sq("project", {
					sharingTablePrefix: "pf_one",
					sharingRevisionColumn: "rev",
					hierarchyControl: { prefix: "Ctl_X" },
				}),
				doc: sq("doc", {
					table: "Documents",
					tenantColumn: "org",
					idColumn: "doc_id",
					resourceVersionColumn: "v",
					sharingTablePrefix: "pf_two",
					hierarchyControl: { prefix: "Ctl_X" },
				}),
			},
		],
	] as const)
		test(label, async () => {
			const plan = sqPlan(descriptors as Record<string, Descriptor>);
			const db = await applied(descriptors as Record<string, Descriptor>);
			try {
				const rows = db
					.query(
						"SELECT type, name, tbl_name FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name",
					)
					.all() as { type: string; name: string; tbl_name: string }[];
				const resources = new Set(plan.families.map((family) => family.resource.name));
				const tables = rows
					.filter((row) => row.type === "table" && !resources.has(row.name))
					.map((row) => row.name)
					.sort();
				const plannedTables = plan.relations
					.filter((relation) => !/^(source|ledger)_|^resource$/.test(relation.role))
					.map((relation) => relation.name)
					.sort();
				expect(tables).toEqual(plannedTables);
				const pairs = (type: string) =>
					rows
						.filter((row) => row.type === type)
						.map((row) => `${row.name} ON ${row.tbl_name}`)
						.sort();
				expect(pairs("index")).toEqual(
					[
						...plan.indexes.map((index) => `${index.name} ON ${index.table}`),
						...plan.relations
							.filter((relation) => relation.name.endsWith("_rolebook_audit"))
							.map(({ name }) => `${name.replace("_rolebook_audit", OPTIONAL_INDEX)} ON ${name}`),
					].sort(),
				);
				expect(pairs("trigger")).toEqual(
					plan.triggers.map((trigger) => `${trigger.name} ON ${trigger.table}`).sort(),
				);
				const registrations = plan.registrations;
				if (registrations.dialect !== "sqlite") throw new Error("expected SQLite");
				const byPrefix = <T extends { sharingTablePrefix: string }>(items: readonly T[]) =>
					[...items].sort((a, b) => (a.sharingTablePrefix < b.sharingTablePrefix ? -1 : 1));
				expect(
					db
						.query(
							"SELECT sharing_table_prefix AS sharingTablePrefix, descriptor_binding AS descriptorBinding FROM main.rolebook_sharing_descriptor_binding ORDER BY 1",
						)
						.all(),
				).toEqual(byPrefix(registrations.descriptorBindings));
				expect(
					db
						.query(
							`SELECT sharing_table_prefix AS sharingTablePrefix, resource_type AS resourceType, descriptor_binding AS descriptorBinding, profile_id AS profileId FROM main."${plan.control.tables.descriptorProfile?.name}" ORDER BY 1`,
						)
						.all(),
				).toEqual(byPrefix(registrations.descriptorProfiles));
				expect(
					db
						.query(
							"SELECT sharing_table_prefix AS sharingTablePrefix, profile_id AS profileId FROM main.rolebook_descriptor_hierarchy_binding ORDER BY 1",
						)
						.all(),
				).toEqual(byPrefix(registrations.descriptorHierarchyBindings));
				for (const family of plan.families) {
					const names = sharingSqlite.sharingTables(
						(descriptors as Record<string, Descriptor>)[family.family] as never,
					);
					const { binding, ...perFamily } = names;
					expect(binding).toBe("rolebook_sharing_descriptor_binding");
					expect(
						Object.fromEntries(Object.entries(family.sharing).map(([role, r]) => [role, r.name])),
					).toEqual(perFamily);
				}
				const control = sharingSqlite.hierarchyControlTables(plan.control.prefix);
				expect(plan.control.profileId).toBe(control.profileId);
				const { schema, prefix, profileId, ...controlNames } = control;
				expect(schema).toBe("main");
				expect(prefix).toBe(plan.control.prefix);
				expect(profileId).toBe(plan.control.profileId);
				expect(
					Object.fromEntries(
						Object.entries(plan.control.tables).map(([role, r]) => [role, r?.name]),
					),
				).toEqual(controlNames);
				// No live-only value is predicted: the collation cache stays unmodelled.
				expect(JSON.stringify(registrations)).not.toContain("collation");
			} finally {
				db.close();
			}
		});
});

describe("prefix boundaries agree with both full generators", () => {
	const pgMigrations = (extra: Descriptor) => () =>
		sharingPostgres.createResourceSharingMigrations(pg("project", extra) as never);
	const sqMigrations = (extra: Descriptor) => () =>
		sharingSqlite.createResourceSharingMigrations(sq("project", extra) as never);
	const pgPlans = (extra: Descriptor) => () => pgPlan({ project: pg("project", extra) });
	const sqPlans = (extra: Descriptor) => () => sqPlan({ project: sq("project", extra) });

	test("sharingTablePrefix: 30 accepted, 31 refused, on both dialects", () => {
		for (const [length, accepted] of [
			[30, true],
			[31, false],
		] as const) {
			const extra = { sharingTablePrefix: "p".repeat(length) };
			expect(generatorAccepts(pgMigrations(extra))).toBe(accepted);
			expect(generatorAccepts(sqMigrations(extra))).toBe(accepted);
			expect(generatorAccepts(pgPlans(extra))).toBe(accepted);
			expect(generatorAccepts(sqPlans(extra))).toBe(accepted);
		}
		refused(sqPlans({ sharingTablePrefix: "p".repeat(31) }), /at most 30/);
	});

	test("PostgreSQL hierarchyControl.prefix: 23 accepted, 24 refused (the naming helper alone allows 25)", () => {
		for (const [length, accepted] of [
			[23, true],
			[24, false],
		] as const) {
			const extra = { hierarchyControl: { schema: "ctl", prefix: "c".repeat(length) } };
			expect(generatorAccepts(pgMigrations(extra))).toBe(accepted);
			expect(generatorAccepts(pgPlans(extra))).toBe(accepted);
		}
		expect(
			generatorAccepts(() =>
				sharingPostgres.hierarchyControlTables({ schema: "ctl", prefix: "c".repeat(25) }),
			),
		).toBe(true);
		refused(pgPlans({ hierarchyControl: { schema: "ctl", prefix: "c".repeat(24) } }), /at most 23/);
	});

	test("SQLite hierarchyControl.prefix: 26 accepted, 27 refused (the naming helper alone allows 30)", () => {
		for (const [length, accepted] of [
			[26, true],
			[27, false],
		] as const) {
			const extra = { hierarchyControl: { prefix: "c".repeat(length) } };
			expect(generatorAccepts(sqMigrations(extra))).toBe(accepted);
			expect(generatorAccepts(sqPlans(extra))).toBe(accepted);
		}
		expect(generatorAccepts(() => sharingSqlite.hierarchyControlTables("c".repeat(30)))).toBe(true);
		refused(sqPlans({ hierarchyControl: { prefix: "c".repeat(27) } }), /at most 26/);
	});
});

describe("modes, namespaces and inventory", () => {
	test("both modes: sources and ledger appear once, with roles and content classes", () => {
		for (const dialect of ["postgres", "sqlite"] as const) {
			for (const mode of ["single", "membership-table"] as const) {
				const options =
					dialect === "postgres"
						? pgOptions({ project: pg("project") })
						: sqOptions({ project: sq("project") });
				const plan = planMembershipPhysicalCatalog(options, context(dialect, mode));
				expect(plan.mode).toBe(mode);
				const head = plan.relations.slice(0, mode === "single" ? 4 : 5);
				const schema = (pgSchema: string) => (dialect === "postgres" ? pgSchema : "main");
				expect(head.map((r) => [r.schema, r.name, r.role, r.content])).toEqual([
					[schema("auth"), "user", "source_user", "application_data"],
					...(mode === "membership-table"
						? [[schema("org"), "member", "source_membership", "application_data"]]
						: []),
					[schema("ledger"), "rb_deployment", "ledger_deployment", "ledger_state"],
					[schema("ledger"), "rb_family", "ledger_families", "ledger_state"],
					[schema("ledger"), "rb_binding", "ledger_bindings", "ledger_state"],
				]);
				// sources + ledger + 16 control + shared registries + resource + 8 Sharing tables
				expect(plan.relations).toHaveLength(head.length + 16 + 2 + 1 + 8);
			}
		}
	});

	test("PostgreSQL resource, Sharing, source, ledger and control schemas can all differ", () => {
		const plan = planMembershipPhysicalCatalog(
			pgOptions(
				{
					a: pg("a", { table: ["res1", "items"], hierarchyControl: { schema: "ctl" } }),
					b: pg("b", { table: ["res2", "items"], hierarchyControl: { schema: "ctl" } }),
				},
				{ sharingSchema: "shr" },
			),
			context("postgres", "membership-table"),
		);
		const schemas = new Set(plan.relations.map((relation) => relation.schema));
		expect([...schemas].sort()).toEqual(["auth", "ctl", "ledger", "org", "res1", "res2", "shr"]);
		expect(plan.families.map((family) => family.resource.schema)).toEqual(["res1", "res2"]);
		const registrations = plan.registrations;
		if (registrations.dialect !== "postgres") throw new Error("expected PostgreSQL");
		expect(registrations.descriptorProfiles.map((row) => row.resourceSchema)).toEqual([
			"res1",
			"res2",
		]);
		const shared = plan.relations.filter((relation) => relation.family === null);
		expect(
			shared.filter((r) => r.resolvedUnqualified).map((r) => [r.schema, r.name, r.content]),
		).toEqual([
			["shr", "rolebook_sharing_descriptor_binding", "exact_registration"],
			["shr", "rolebook_access_delivery_origin", "migration_seed"],
		]);
		expect(plan.control.tables.tenantKeyCodec?.content).toBe("migration_seed");
		expect(plan.control.tables.descriptorProfile?.content).toBe("exact_registration");
		expect(plan.control.tables.controlReceipt?.content).toBe("retry_state");
	});

	test("SQLite: main only, descriptor hierarchy binding and admission bootstrap, nothing unqualified", () => {
		const plan = sqPlan({ project: sq("project") });
		expect(new Set(plan.relations.map((relation) => relation.schema))).toEqual(new Set(["main"]));
		expect(plan.relations.some((relation) => relation.resolvedUnqualified)).toBe(false);
		expect(plan.control.tables.admissionBootstrap?.name).toBe(
			"rolebook_control_admission_bootstrap",
		);
		expect(plan.control.tables.tenantKeyCodec).toBeUndefined();
		expect(plan.relations.map((relation) => relation.name)).toContain(
			"rolebook_descriptor_hierarchy_binding",
		);
		expect(plan.sharingSchema).toBeNull();
		expect(plan.tenantSqlType).toBeNull();
	});

	test("defaults and overrides of the sharing revision column", () => {
		expect(sqPlan({ project: sq("project") }).families[0]?.storage.sharingRevisionColumn).toBe(
			"rolebook_sharing_revision",
		);
		expect(
			sqPlan({ project: sq("project", { sharingRevisionColumn: "rev" }) }).families[0]?.storage
				.sharingRevisionColumn,
		).toBe("rev");
	});
});

describe("determinism and immutability", () => {
	test("input order never changes the plan", () => {
		const a = pg("alpha", { hierarchyControl: { schema: "ctl" } });
		const b = pg("beta", { table: "app2.betas", hierarchyControl: { schema: "ctl" } });
		const c = pg("gamma", { hierarchyControl: { schema: "ctl" } });
		const one = planMembershipPhysicalCatalog(
			{
				resourceTypes: ["alpha", "beta", "gamma"],
				descriptors: { alpha: a, beta: b, gamma: c },
				sharingSchema: "s",
			},
			context("postgres"),
		);
		const two = planMembershipPhysicalCatalog(
			{
				sharingSchema: "s",
				descriptors: { gamma: c, alpha: a, beta: b },
				resourceTypes: ["gamma", "beta", "alpha"],
			},
			context("postgres"),
		);
		expect(two).toEqual(one);
		expect(two.expectedCatalog).toBe(one.expectedCatalog);
	});

	test("code-unit order, without locale effects", () => {
		const plan = sqPlan({ b_x: sq("b_x"), b: sq("b"), a9: sq("a9"), ab: sq("ab") });
		expect(plan.families.map((family) => family.family)).toEqual(["a9", "ab", "b", "b_x"]);
	});

	test("the plan is deeply frozen and later input changes change nothing", () => {
		const descriptor = sq("project");
		const hierarchyControl = { prefix: "ctl" };
		descriptor.hierarchyControl = hierarchyControl;
		const types = ["project"];
		const options = { resourceTypes: types, descriptors: { project: descriptor } };
		const plan = planMembershipPhysicalCatalog(options, context("sqlite"));
		deeplyFrozen(plan);
		const before = plan.expectedCatalog;
		descriptor.sharingTablePrefix = "other";
		hierarchyControl.prefix = "zzz";
		types.push("more");
		expect(plan.expectedCatalog).toBe(before);
		expect(plan.control.prefix).toBe("ctl");
		for (const value of Object.values(plan))
			expect(value instanceof Map || value instanceof Set).toBe(false);
	});

	test("the context is copied, not retained", () => {
		const ctx = context("sqlite");
		const plain = { source: { ...ctx.source, user: { ...ctx.source.user } }, ledger: ctx.ledger };
		const plan = planMembershipPhysicalCatalog(sqOptions({ project: sq("project") }), plain);
		plain.source.user.table = "changed";
		expect(plan.relations[0]?.name).toBe("user");
	});

	test("no callback is invoked, and none is needed", () => {
		callbackCalls = 0;
		pgPlan({
			project: pg("project", { resourceVersion: resourceFromRow, resourceColumns: ["x"] }),
		});
		const { resourceFromRow: _omitted, ...projection } = sq("project");
		expect(sqPlan({ project: projection }).families).toHaveLength(1);
		expect(callbackCalls).toBe(0);
		refused(
			() => sqPlan({ project: sq("project", { resourceFromRow: "fn" }) }),
			/must be a function/,
		);
		refused(
			() => sqPlan({ project: sq("project", { resourceColumns: "x" }) }),
			/resourceColumns must be an array/,
		);
	});

	test("the ledger's SQL text never defines identity", () => {
		const ctx = context("postgres");
		const forged = {
			...ctx,
			ledger: { ...ctx.ledger, deployment: { name: "rb_deployment", sql: '"elsewhere"."x"' } },
		};
		const options = pgOptions({ project: pg("project") });
		expect(planMembershipPhysicalCatalog(options, forged)).toEqual(
			planMembershipPhysicalCatalog(options, ctx),
		);
	});
});

describe("capture refusals", () => {
	test("proxies, accessors, symbols, non-plain objects and unknown fields", () => {
		let reads = 0;
		const getter = sq("project");
		Object.defineProperty(getter, "table", {
			enumerable: true,
			get() {
				reads++;
				return "projects";
			},
		});
		refused(() => sqPlan({ project: getter }), /table must be a data property/);
		expect(reads).toBe(0);
		let traps = 0;
		const trap = new Proxy(sq("project"), {
			ownKeys(target) {
				traps++;
				return Reflect.ownKeys(target);
			},
		});
		refused(() => sqPlan({ project: trap }), /must be a plain object/);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					new Proxy(sqOptions({ project: sq("project") }), {}),
					context("sqlite"),
				),
			/catalog must be a plain object/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					{ resourceTypes: new Proxy(["project"], {}), descriptors: { project: sq("project") } },
					context("sqlite"),
				),
			/resourceTypes must be an array/,
		);
		expect(traps).toBe(0);
		refused(() => sqPlan({ project: { ...sq("project"), [Symbol("x")]: 1 } }), /only string keys/);
		refused(
			() => sqPlan({ project: sq("project", { schema: "x" }) }),
			/schema is not a known option/,
		);
		refused(() => sqPlan({ project: new Map() as never }), /must be a plain object/);
		class Kit {
			resourceType = "project";
		}
		refused(() => sqPlan({ project: new Kit() as never }), /must be a plain object/);
		refused(() => sqPlan({ project: sq("project") }, { extra: 1 }), /extra is not a known option/);
		const hidden = sq("project");
		Object.defineProperty(hidden, "idColumn", { value: "id", enumerable: false });
		refused(() => sqPlan({ project: hidden }), /idColumn must be enumerable/);
	});

	test("sparse, duplicate, empty, oversized and malformed resource type lists", () => {
		const d = { project: sq("project") };
		const sparse: string[] = [];
		sparse[1] = "project";
		const cases: [unknown, RegExp][] = [
			[sparse, /dense, non-empty array/],
			[[], /dense, non-empty array/],
			["project", /dense, non-empty array/],
			[["project", "project"], /listed more than once/],
			[["Project"], /lowercase letter/],
			[["p".repeat(129)], /lowercase letter/],
		];
		for (const [resourceTypes, message] of cases)
			refused(
				() => planMembershipPhysicalCatalog({ resourceTypes, descriptors: d }, context("sqlite")),
				message,
			);
		const type128 = `p${"x".repeat(127)}`;
		expect(
			sqPlan({ [type128]: sq(type128, { table: "t128", sharingTablePrefix: "p128" }) }).families,
		).toHaveLength(1);
	});

	test("1 to 64 families", () => {
		const many = (count: number) =>
			Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${i}`, sq(`f${i}`)])) as Record<
				string,
				Descriptor
			>;
		expect(sqPlan(many(64)).families).toHaveLength(64);
		refused(() => sqPlan(many(65)), /at most 64/);
	});

	test("exact set agreement and descriptor identity", () => {
		refused(
			() =>
				planMembershipPhysicalCatalog(
					{ resourceTypes: ["project", "doc"], descriptors: { project: sq("project") } },
					context("sqlite"),
				),
			/descriptors\.doc is missing/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					{ resourceTypes: ["project"], descriptors: { project: sq("project"), doc: sq("doc") } },
					context("sqlite"),
				),
			/descriptors\.doc is not a known option/,
		);
		refused(() => sqPlan({ project: sq("doc") }), /resourceType must be exactly its key "project"/);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					{ resourceTypes: ["constructor"], descriptors: {} },
					context("sqlite"),
				),
			/descriptors\.constructor is missing/,
		);
	});

	test("context: explicit non-system PostgreSQL schemas, SQLite main only", () => {
		const options = pgOptions({ project: pg("project") });
		const ctx = context("postgres");
		refused(
			() =>
				planMembershipPhysicalCatalog(options, {
					...ctx,
					ledger: { ...ctx.ledger, schema: undefined },
				}),
			/ledger\.schema is required/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(options, {
					...ctx,
					source: { ...ctx.source, user: { ...ctx.source.user, schema: null } },
				}),
			/user\.schema is required/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					options,
					context("postgres", "single", { authSchema: "pg_catalog" }),
				),
			/system or temporary schema/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					options,
					context("postgres", "single", { ledgerSchema: "information_schema" }),
				),
			/system or temporary schema/,
		);
		const sqlite = context("sqlite");
		refused(
			() =>
				planMembershipPhysicalCatalog(sqOptions({ project: sq("project") }), {
					...sqlite,
					ledger: { ...sqlite.ledger, schema: "main" },
				}),
			/ledger\.schema is PostgreSQL only/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(sqOptions({ project: sq("project") }), {
					...sqlite,
					extra: 1,
				}),
			/extra is not a known option/,
		);
	});
});

describe("strict list and callback capture", () => {
	let traps = 0;
	/** Every trap lookup on this handler is counted, so a Proxy over it records any trap that runs. */
	const countingHandler = new Proxy(
		{},
		{
			get() {
				traps++;
				return undefined;
			},
		},
	) as ProxyHandler<object>;
	let getterCalls = 0;
	let iteratorCalls = 0;
	const resetCounters = () => {
		traps = 0;
		getterCalls = 0;
		iteratorCalls = 0;
	};

	function revoked(target: object): unknown {
		const { proxy, revoke } = Proxy.revocable(target, {});
		revoke();
		return proxy;
	}

	/** Every malformed or proxied shape of a list whose well-formed spelling is `base`. */
	function malformed(base: readonly unknown[]): (readonly [string, unknown])[] {
		const make = (): unknown[] => [...base];
		const withKey = (key: PropertyKey, descriptor: PropertyDescriptor) => {
			const value = make();
			Object.defineProperty(value, key, descriptor);
			return value;
		};
		const getter: PropertyDescriptor = {
			enumerable: true,
			configurable: true,
			get() {
				getterCalls++;
				return base[0];
			},
		};
		const hole = make();
		delete hole[0];
		const offsetHole = base.slice(0, -1);
		offsetHole.length = base.length;
		Object.defineProperty(offsetHole, "extra", { value: base.at(-1), enumerable: true });
		const oversized: unknown[] = [];
		oversized.length = 2 ** 32 - 1;
		class Sub extends Array {}
		return [
			["symbol key", withKey(Symbol("x"), { value: 1, enumerable: true })],
			[
				"own iterator",
				withKey(Symbol.iterator, {
					value() {
						iteratorCalls++;
						return [][Symbol.iterator]();
					},
				}),
			],
			["extra own field", withKey("extra", { value: 1, enumerable: true })],
			["extra non-enumerable field", withKey("extra", { value: 1 })],
			["extra accessor", withKey("extra", getter)],
			["index accessor", withKey(0, getter)],
			[
				"non-enumerable index",
				withKey(0, { value: base[0], enumerable: false, writable: true, configurable: true }),
			],
			["hole", hole],
			["hole offset by an extra key", offsetHole],
			["oversized sparse array", oversized],
			["Array subclass", Object.setPrototypeOf(make(), Sub.prototype)],
			["null-prototype array", Object.setPrototypeOf(make(), null)],
			["Array.prototype", Array.prototype],
			["array-like object", { ...make(), length: base.length }],
			["live proxy", new Proxy(make(), countingHandler)],
			["live callable proxy", new Proxy(() => {}, countingHandler)],
			["revoked array proxy", revoked(make())],
			["revoked object proxy", revoked({})],
			["revoked callable proxy", revoked(() => {})],
			["proxy of a revoked proxy", new Proxy(revoked(make()) as object, countingHandler)],
		];
	}

	test("resourceTypes: only a plain dense array, refused before any trap, getter or iterator runs", () => {
		resetCounters();
		for (const [label, resourceTypes] of malformed(["project"]))
			refused(
				() =>
					planMembershipPhysicalCatalog(
						{ resourceTypes, descriptors: { project: sq("project") } },
						context("sqlite"),
					),
				label.includes("proxy")
					? /catalog\.resourceTypes must be an array, not a Proxy/
					: /catalog\.resourceTypes must be a dense, non-empty array of at most 64/,
			);
		expect([traps, getterCalls, iteratorCalls]).toEqual([0, 0, 0]);
		const frozen = planMembershipPhysicalCatalog(
			{ resourceTypes: Object.freeze(["project"]), descriptors: { project: sq("project") } },
			context("sqlite"),
		);
		expect(frozen).toEqual(sqPlan({ project: sq("project") }));
	});

	test("a PostgreSQL table tuple has exactly two plain positions, which may share a spelling", () => {
		resetCounters();
		for (const [label, table] of malformed(["app", "projects"]))
			refused(
				() => pgPlan({ project: pg("project", { table }) }),
				label.includes("proxy")
					? /descriptors\.project\.table must be an array, not a Proxy/
					: /descriptors\.project\.table must be schema-qualified/,
			);
		expect([traps, getterCalls, iteratorCalls]).toEqual([0, 0, 0]);
		// The positions are roles, not a set: a table may be spelled like its schema.
		const dotted = pgPlan({ project: pg("project", { table: "app.app" }) });
		expect(pgPlan({ project: pg("project", { table: ["app", "app"] }) })).toEqual(dotted);
		expect(pgPlan({ project: pg("project", { table: Object.freeze(["app", "app"]) }) })).toEqual(
			dotted,
		);
		expect(dotted.families[0]?.storage).toMatchObject({
			descriptorBinding: "project|app.app|tenant_id|id|text|text|version|rolebook_sharing_revision",
			resourceSchema: "app",
			resourceTable: "app",
		});
		expect(dotted.families[0]?.resource).toMatchObject({ schema: "app", name: "app" });
	});

	for (const dialect of ["postgres", "sqlite"] as const) {
		const descriptor = dialect === "postgres" ? pg : sq;
		const plan = (extra: Descriptor) =>
			planMembershipPhysicalCatalog(
				(dialect === "postgres" ? pgOptions : sqOptions)({ project: descriptor("project", extra) }),
				context(dialect),
			);
		const where = /descriptors\.project\.resourceColumns/;

		test(`${dialect} resourceColumns: 0 to 1024 adapter column names, ignored by the plan`, () => {
			const baseline = plan({});
			const columns = Array.from({ length: 1024 }, (_, index) => `c${index}`);
			for (const resourceColumns of [
				[],
				Object.freeze([]),
				["title", "id", "visibility", "title"],
				Object.freeze(["title", "id", "visibility", "title"]),
				["tenant_id", "id", "version", "rolebook_sharing_revision", "TITLE", "title"],
				columns,
				Array.from({ length: 1024 }, () => "title"),
			]) {
				const withColumns = plan({ resourceColumns });
				expect(withColumns).toEqual(baseline);
				expect(withColumns.expectedCatalog).toBe(baseline.expectedCatalog);
				expect(JSON.stringify(withColumns)).not.toContain("visibility");
			}
			refused(
				() => plan({ resourceColumns: [...columns, "c1024"] }),
				/resourceColumns must be an array of at most 1024 column names/,
			);
		});

		test(`${dialect} resourceColumns: malformed lists and names are configuration errors`, () => {
			resetCounters();
			for (const [label, resourceColumns] of malformed(["title"]))
				refused(
					() => plan({ resourceColumns }),
					label.includes("proxy")
						? /descriptors\.project\.resourceColumns must be an array, not a Proxy/
						: /descriptors\.project\.resourceColumns must be an array of at most 1024/,
				);
			for (const resourceColumns of ["title", null, { 0: "title" }])
				refused(() => plan({ resourceColumns }), where);
			for (const column of [
				123,
				"",
				"bad-name",
				"app.title",
				"x".repeat(64),
				new Proxy(["title"], countingHandler),
			])
				refused(() => plan({ resourceColumns: ["id", column] }), /resourceColumns\[1\]/);
			expect([traps, getterCalls, iteratorCalls]).toEqual([0, 0, 0]);
			// SQLite's adapter refuses its reserved prefix in any identifier; PostgreSQL has none.
			if (dialect === "sqlite")
				refused(() => plan({ resourceColumns: ["SQLite_x"] }), /resourceColumns\[0\].*sqlite_/);
			else expect(plan({ resourceColumns: ["sqlite_x"] })).toEqual(plan({}));
		});
	}

	test("resourceFromRow and resourceVersion: ordinary functions only, never a Proxy, never called", () => {
		callbackCalls = 0;
		traps = 0;
		const call = () => {
			callbackCalls++;
		};
		const refusedCallbacks: unknown[] = [
			new Proxy(call, countingHandler),
			new Proxy(call, {}),
			revoked(call),
			new Proxy(revoked(call) as object, countingHandler),
			new Proxy({}, countingHandler),
			revoked({}),
			{},
			"call",
		];
		for (const field of ["resourceFromRow", "resourceVersion"]) {
			for (const value of refusedCallbacks)
				for (const run of [
					() => pgPlan({ project: pg("project", { [field]: value }) }),
					() => sqPlan({ project: sq("project", { [field]: value }) }),
				])
					refused(run, new RegExp(`${field} must be a function, never a Proxy`));
			for (const value of [
				call,
				function named() {
					callbackCalls++;
				},
				async () => {
					callbackCalls++;
				},
				call.bind(null),
				class Row {
					readonly row = true;
				},
			]) {
				expect(pgPlan({ project: pg("project", { [field]: value }) }).families).toHaveLength(1);
				expect(sqPlan({ project: sq("project", { [field]: value }) }).families).toHaveLength(1);
			}
		}
		expect([callbackCalls, traps]).toEqual([0, 0]);
	});

	test("revoked and callable proxies for records are configuration errors too", () => {
		for (const value of [revoked({}), revoked(() => {}), new Proxy(() => {}, {})]) {
			refused(
				() => planMembershipPhysicalCatalog(value, context("sqlite")),
				/catalog must be a plain object/,
			);
			refused(() => sqPlan({ project: value as Descriptor }), /must be a plain object/);
			refused(
				() => pgPlan({ project: pg("project", { hierarchyControl: value }) }),
				/hierarchyControl must be a plain object/,
			);
			refused(
				() => planMembershipPhysicalCatalog(sqOptions({ project: sq("project") }), value),
				/catalog context must be a plain object/,
			);
		}
	});
});

describe("dialect grammar and supported subset", () => {
	test("PostgreSQL requires schema-qualified tables and one explicit Sharing schema", () => {
		refused(() => pgPlan({ project: pg("project", { table: "projects" }) }), /schema-qualified/);
		refused(() => pgPlan({ project: pg("project", { table: ["projects"] }) }), /schema-qualified/);
		refused(() => pgPlan({ project: pg("project", { table: "a.b.c" }) }), /schema-qualified/);
		refused(
			() => pgPlan({ project: pg("project", { table: ["a", "b", "c"] }) }),
			/schema-qualified/,
		);
		refused(() => pgPlan({ project: pg("project", { table: ["pg_temp", "t"] }) }), /system/);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					{ resourceTypes: ["project"], descriptors: { project: pg("project") } },
					context("postgres"),
				),
			/sharingSchema is required/,
		);
		refused(() => pgPlan({ project: pg("project") }, { sharingSchema: "pg_toast" }), /system/);
		refused(
			() => pgPlan({ project: pg("project", { hierarchyControl: { prefix: "x" } }) }),
			/hierarchyControl\.schema must be a SQL identifier/,
		);
		refused(() => pgPlan({ project: pg("project", { tenantSqlType: "int" }) }), /"text" or "uuid"/);
	});

	test("SQLite refuses PostgreSQL-only fields, qualified tables and sqlite_ names", () => {
		refused(() => sqPlan({ project: sq("project", { tenantSqlType: "text" }) }), /PostgreSQL only/);
		refused(
			() => sqPlan({ project: sq("project", { resourceSqlType: undefined }) }),
			/PostgreSQL only/,
		);
		refused(() => sqPlan({ project: sq("project") }, { sharingSchema: "main" }), /PostgreSQL only/);
		refused(
			() => sqPlan({ project: sq("project", { hierarchyControl: { schema: "main" } }) }),
			/schema is not a known option/,
		);
		refused(() => sqPlan({ project: sq("project", { table: "main.projects" }) }), /unqualified/);
		refused(() => sqPlan({ project: sq("project", { table: ["projects"] }) }), /unqualified/);
		refused(() => sqPlan({ project: sq("project", { table: "SQLITE_x" }) }), /sqlite_/);
		refused(() => sqPlan({ project: sq("project", { tenantColumn: "sqlite_t" }) }), /sqlite_/);
		refused(
			() => sqPlan({ project: sq("project", { hierarchyControl: { prefix: "Sqlite_c" } }) }),
			/sqlite_/,
		);
		refused(
			() => sqPlan({ project: sq("project", { sharingTablePrefix: "Project" }) }),
			/lowercase/,
		);
		refused(() => sqPlan({ project: sq("project", { sharingTablePrefix: "sqlite" }) }), /sqlite_/);
	});

	test("column roles: distinct as the dialect compares names; SQLite read aliases reserved", () => {
		refused(() => sqPlan({ project: sq("project", { idColumn: "TENANT_ID" }) }), /distinct/);
		refused(
			() => sqPlan({ project: sq("project", { sharingRevisionColumn: "Version" }) }),
			/distinct/,
		);
		expect(pgPlan({ project: pg("project", { idColumn: "TENANT_ID" }) }).families).toHaveLength(1);
		refused(() => pgPlan({ project: pg("project", { idColumn: "tenant_id" }) }), /distinct/);
		refused(
			() => pgPlan({ project: pg("project", { sharingRevisionColumn: "version" }) }),
			/distinct/,
		);
		for (const alias of ["__rolebook_sharing_revision", "__rolebook_resource_version"])
			refused(
				() => sqPlan({ project: sq("project", { resourceVersionColumn: alias }) }),
				/reserved/,
			);
		refused(() => pgPlan({ project: pg("project", { idColumn: "bad-name" }) }), /SQL identifier/);
	});

	test("unsupported extensions are refused", () => {
		for (const field of ["governance", "delegation"])
			for (const run of [
				() => pgPlan({ project: pg("project", { [field]: { tablePrefix: "g" } }) }),
				() => sqPlan({ project: sq("project", { [field]: { tablePrefix: "g" } }) }),
			])
				refused(run, /not supported by the membership catalog/);
		for (const option of ["policyStore", "teams", "mapWorkspaceAssignments", "delegated"])
			refused(() => sqPlan({ project: sq("project") }, { [option]: {} }), /not supported/);
		for (const option of [
			"accessChangeDelivery",
			"protectedWrites",
			"approvals",
			"localIdentityProjection",
		])
			refused(() => sqPlan({ project: sq("project") }, { [option]: {} }), /not a known option/);
	});

	test("one control profile, spelled exactly the same", () => {
		refused(
			() =>
				sqPlan({
					a: sq("a", { hierarchyControl: { prefix: "Ctl" } }),
					b: sq("b", { hierarchyControl: { prefix: "ctl" } }),
				}),
			/one profile/,
		);
		refused(
			() =>
				sqPlan({ a: sq("a"), b: sq("b", { hierarchyControl: { prefix: "rolebook_control2" } }) }),
			/one profile/,
		);
		// Distinct resource schemas default to distinct control schemas: refused without one explicit profile.
		refused(() => pgPlan({ a: pg("a"), b: pg("b", { table: "other.bs" }) }), /one profile/);
		expect(
			pgPlan({
				a: pg("a", { hierarchyControl: { schema: "app", prefix: "rolebook_control" } }),
				b: pg("b"),
			}).control.profileId,
		).toBe('["app","rolebook_control"]');
	});

	test("one tenant type; a pinned uuid tenant must be canonical", () => {
		refused(() => pgPlan({ a: pg("a"), b: pg("b", { tenantSqlType: "uuid" }) }), /one tenant type/);
		const uuid = { project: pg("project", { tenantSqlType: "uuid" }) };
		refused(
			() =>
				planMembershipPhysicalCatalog(
					pgOptions(uuid),
					context("postgres", "single", { tenantId: "acme" }),
				),
			/canonical lowercase UUID/,
		);
		refused(
			() =>
				planMembershipPhysicalCatalog(
					pgOptions(uuid),
					context("postgres", "single", { tenantId: "0F8FAD5B-D9CB-469F-A165-70867728950E" }),
				),
			/canonical lowercase UUID/,
		);
		const plan = planMembershipPhysicalCatalog(
			pgOptions(uuid),
			context("postgres", "single", { tenantId: "0f8fad5b-d9cb-469f-a165-70867728950e" }),
		);
		expect(plan.tenantSqlType).toBe("uuid");
		expect(
			planMembershipPhysicalCatalog(pgOptions(uuid), context("postgres", "membership-table"))
				.tenantSqlType,
		).toBe("uuid");
	});
});

describe("collisions", () => {
	test("two families on one resource table, or one prefix", () => {
		refused(
			() => sqPlan({ a: sq("a", { table: "items" }), b: sq("b", { table: "ITEMS" }) }),
			/resource table of b "main"\."ITEMS" collides with the resource table of a/,
		);
		expect(
			pgPlan({
				a: pg("a", { table: "x.items", hierarchyControl: { schema: "c" } }),
				b: pg("b", { table: "y.items", hierarchyControl: { schema: "c" } }),
			}).families,
		).toHaveLength(2);
		refused(
			() => pgPlan({ a: pg("a", { table: "x.items" }), b: pg("b", { table: "x.items" }) }),
			/collides/,
		);
		refused(
			() =>
				sqPlan({
					a: sq("a", { sharingTablePrefix: "same" }),
					b: sq("b", { sharingTablePrefix: "same" }),
				}),
			/sharing_owner table of b "main"\."same_rolebook_owner" collides/,
		);
	});

	test("resources against sources, ledgers, Sharing tables, control tables and named indexes", () => {
		refused(
			() => sqPlan({ project: sq("project", { table: "USER" }) }),
			/collides with the source_user/,
		);
		refused(
			() => sqPlan({ project: sq("project", { table: "rb_family" }) }),
			/collides with the ledger_families/,
		);
		refused(() => sqPlan({ a: sq("a"), b: sq("b", { table: "a_rolebook_member" }) }), /collides/);
		refused(
			() => sqPlan({ project: sq("project", { table: "rolebook_control_group_node" }) }),
			/collides with the control_groupNode/,
		);
		refused(
			() => sqPlan({ project: sq("project", { table: "rolebook_descriptor_hierarchy_binding" }) }),
			/collides with the descriptor_hierarchy_binding/,
		);
		refused(
			() => sqPlan({ a: sq("a"), b: sq("b", { table: "A_rolebook_owner_subject_idx" }) }),
			/index of a "main"\."a_rolebook_owner_subject_idx" collides with the resource table of b/,
		);
		// PostgreSQL: the tenant-resource key lives in the resource schema.
		refused(
			() => pgPlan({ a: pg("a"), b: pg("b", { table: "app.a_rolebook_owner_resource_key" }) }),
			/index of a "app"\."a_rolebook_owner_resource_key" collides with the resource table of b/,
		);
		expect(
			pgPlan({ a: pg("a"), b: pg("b", { table: "app.a_rolebook_owner_subject_idx" }) }).families,
		).toHaveLength(2);
		// PostgreSQL names are case-exact: a different spelling is a different relation.
		expect(pgPlan({ project: pg("project", { table: "auth.User" }) }).families).toHaveLength(1);
		refused(() => pgPlan({ project: pg("project", { table: "auth.user" }) }), /source_user/);
		refused(
			() => pgPlan({ project: pg("project", { table: "ledger.rb_binding" }) }),
			/ledger_bindings/,
		);
	});

	test("the ledger migration's rblm_ namespace", () => {
		refused(
			() => sqPlan({ project: sq("project", { sharingTablePrefix: "rblm" }) }),
			/reserved "rblm_" prefix/,
		);
		refused(
			() => sqPlan({ project: sq("project", { table: "RBLM_items" }) }),
			/reserved "rblm_" prefix/,
		);
		refused(
			() => pgPlan({ project: pg("project", { table: "ledger.rblm_items" }) }),
			/reserved "rblm_" prefix/,
		);
		// Outside the ledger's schema it is an ordinary name.
		expect(
			pgPlan({ project: pg("project", { sharingTablePrefix: "rblm" }) }).families,
		).toHaveLength(1);
	});
});

describe("plan contents carry no claim of state", () => {
	test("no ready, verified, fresh, enrolled or admitted flag", () => {
		const plan: MembershipPhysicalCatalogPlan = sqPlan({ project: sq("project") });
		const text = JSON.stringify(plan);
		for (const word of ["ready", "verified", "fresh", "enrolled", "admitted", "empty"])
			expect(text.toLowerCase()).not.toContain(`"${word}"`);
		expect(Object.keys(plan).sort()).toEqual([
			"catalog",
			"control",
			"dialect",
			"expectedCatalog",
			"families",
			"indexes",
			"mode",
			"registrations",
			"relations",
			"sharingSchema",
			"tenantSqlType",
			"triggers",
		]);
	});
});
