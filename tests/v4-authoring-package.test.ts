import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";

const root = join(import.meta.dir, "..");
const dist = join(root, "dist");

/** Every module statically reachable from `entry` through relative `import`/`export ... from`. */
function importClosure(entry: string): Set<string> {
	const seen = new Set<string>();
	const visit = (file: string): void => {
		if (seen.has(file)) return;
		seen.add(file);
		const source = readFileSync(file, "utf8");
		for (const match of source.matchAll(/(?:import|export)\s[^;]*?from\s*"(\.{1,2}\/[^"]+)"/g))
			visit(normalize(join(dirname(file), match[1] as string)));
		for (const match of source.matchAll(/import\s*\(\s*"([^"]+)"\s*\)/g))
			visit(normalize(join(dirname(file), match[1] as string)));
	};
	visit(entry);
	return new Set([...seen].map((file) => relative(dist, file)));
}

describe("@rolebook/core/authoring package entry", () => {
	test("the package exports ./authoring next to the existing subpaths", () => {
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			exports: Record<string, unknown>;
		};
		expect(manifest.exports["./authoring"]).toEqual({
			types: "./dist/authoring.d.ts",
			import: "./dist/authoring.js",
		});
		expect(Object.keys(manifest.exports)).toEqual([
			".",
			"./middleware/hono",
			"./middleware/express",
			"./middleware/fastify",
			"./authoring",
			"./query-analysis",
			"./typed",
		]);
	});

	test("the root entry neither exports nor loads the authoring module", () => {
		expect(readFileSync(join(root, "src/index.ts"), "utf8")).not.toContain("authoring");
		const closure = importClosure(join(dist, "index.js"));
		expect(closure.has("index.js")).toBe(true);
		expect(closure.has("internal/policy.js")).toBe(true);
		expect([...closure].filter((file) => file.includes("authoring"))).toEqual([]);
		expect(closure.has("internal/strict-policy.js")).toBe(false);
		const authoring = importClosure(join(dist, "authoring.js"));
		expect(authoring.has("internal/authoring-schema.js")).toBe(true);
		expect(authoring.has("define.js")).toBe(true);
		expect(authoring.has("internal/strict-policy.js")).toBe(true);
		expect(authoring.has("index.js")).toBe(false);
	});

	test("only the typed entry loads the typed compiler, and it loads no other entry", () => {
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
			exports: Record<string, { import: string }>;
		};
		for (const [subpath, entry] of Object.entries(manifest.exports)) {
			const files = [...importClosure(join(root, entry.import))];
			const typed = files.filter((file) => /^typed\.js$|^internal\/typed\//.test(file)).sort();
			expect(typed, subpath).toEqual(
				subpath === "./typed"
					? [
							"internal/typed/capture.js",
							"internal/typed/emit.js",
							"internal/typed/handle.js",
							"internal/typed/program.js",
							"typed.js",
						]
					: [],
			);
			if (subpath !== "./typed") continue;
			expect(files.filter((file) => /authoring|strict-policy|^index\.js$/.test(file))).toEqual([]);
			expect(files).toContain("internal/runtime.js");
		}
	});

	test("the built JavaScript and declarations are importable by package name", async () => {
		expect(existsSync(join(dist, "authoring.d.ts"))).toBe(true);
		const declarations = readFileSync(join(dist, "authoring.d.ts"), "utf8");
		for (const name of [
			"FactSchema",
			"FactDeclaration",
			"FactType",
			"Diagnostic",
			"DiagnosticCode",
			"PolicyAnalysis",
			"CompilePolicyResult",
			"StrictPointResult",
			"StrictPointAuthorizer",
			"CompileStrictPointResult",
			"ValidateFactsResult",
			"EditorDiagnostic",
			"AuthoringIntrospection",
			"AuthoringResource",
			"AuthoringAction",
			"AuthoringFact",
			"AuthoringOperatorOption",
			"AuthoringRole",
			"AuthoringValueKind",
		])
			expect(declarations).toMatch(new RegExp(`export (?:type|interface) ${name}\\b`));
		const byName = await import("@rolebook/core/authoring");
		const built = await import("../dist/authoring.js");
		expect(byName).toBe(built);
		expect(Object.keys(built).sort()).toEqual([
			"FactSchemaError",
			"analyzePolicy",
			"compilePolicy",
			"compileStrictPoint",
			"defineFactSchema",
			"introspectAuthoring",
			"toEditorDiagnostics",
			"validateFacts",
		]);
		const core = await import("@rolebook/core");
		expect(Object.keys(core)).not.toContain("defineFactSchema");
		const schema = built.defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "consumer",
			facts: { "subject.team": { types: ["string"] } },
		});
		const policy = core.definePolicy({
			resources: { doc: { actions: ["read"] } },
			roles: {
				member: {
					scope: "doc",
					rules: [
						{
							effect: "allow",
							permission: "doc:read",
							where: { fact: "subject.team", operator: "equals", value: "a" },
						},
					],
				},
			},
		});
		const compiled = built.compilePolicy(policy, schema);
		expect(compiled.ok && compiled.policy).toBe(policy);
	});
});
