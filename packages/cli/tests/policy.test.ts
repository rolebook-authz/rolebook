import { describe, expect, test } from "bun:test";
import { diffPolicies } from "@rolebook/core";
import { diffLines } from "../src/commands/policy.js";
import { loadPolicy } from "../src/policy-file.js";
import { run } from "./harness.js";
import { POLICY, project } from "./temp.js";

const ONE_ROLE = { r: { scope: "org", rules: [{ effect: "allow", permission: "org:read" }] } };

const changed = {
	version: "1.1.0",
	resources: { project: { actions: ["read", "update", "delete"] }, folder: { actions: ["read"] } },
	roles: {
		viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:update" },
				{ effect: "deny", permission: "project:delete", fields: ["title"] },
			],
		},
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] },
	},
};

describe("policy diff", () => {
	test("identical policies exit 0", async () => {
		const dir = project({ "a.json": POLICY, "b.json": POLICY });
		const result = await run(["policy", "diff", "a.json", "b.json"], { cwd: dir });
		expect(result).toEqual({ code: 0, stdout: "a.json and b.json are identical.\n", stderr: "" });
	});

	test("a version-only difference exits 1", async () => {
		const dir = project({ "a.json": POLICY, "b.json": { ...POLICY, version: "next" } });
		expect((await run(["policy", "diff", "a.json", "b.json"], { cwd: dir })).code).toBe(1);
	});

	test("different policies exit 1 and list every difference", async () => {
		const dir = project({ "staging.json": POLICY, "production.json": changed });
		const result = await run(["policy", "diff", "staging.json", "production.json"], { cwd: dir });
		expect(result.code).toBe(1);
		expect(result.stdout).toContain("Version: 1.0.0 → 1.1.0");
		expect(result.stdout).toContain("+ resource folder");
		expect(result.stdout).toContain("~ resource project");
		expect(result.stdout).toContain("    + action delete");
		expect(result.stdout).toContain("+ role folder_viewer");
		expect(result.stdout).toContain("    - inherits viewer");
		expect(result.stdout).toContain("    + deny project:delete fields title");
		const json = await run(["policy", "diff", "staging.json", "production.json", "--json"], {
			cwd: dir,
		});
		expect(JSON.parse(json.stdout).identical).toBe(false);
		const reverse = await run(["policy", "diff", "production.json", "staging.json"], { cwd: dir });
		expect(reverse.stdout).toContain("- resource folder");
		expect(reverse.stdout).toContain("- role folder_viewer");
		expect(reverse.stdout).toContain("    - action delete");
	});

	test("renders scope, parent, recursion, reordering and conditions", () => {
		const structure = diffPolicies(
			{
				resources: { org: { actions: ["read"] }, folder: { actions: ["read"] } },
				roles: ONE_ROLE,
			} as never,
			{
				resources: {
					org: { actions: ["read"] },
					folder: { actions: ["read"], parent: "org", recursive: true },
				},
				roles: ONE_ROLE,
			} as never,
		);
		const structureText = diffLines(structure, "a", "b").join("\n");
		expect(structureText).toContain("parent: (none) → org");
		expect(structureText).toContain("recursive: false → true");
		const resources = { org: { actions: ["read"] }, folder: { actions: ["read"], parent: "org" } };
		const scoped = diffPolicies(
			{
				resources,
				roles: {
					r: {
						scope: "org",
						rules: [
							{
								effect: "allow",
								permission: "folder:read",
								where: { fact: "resource.public", operator: "equals", value: true },
							},
						],
					},
				},
			} as never,
			{
				resources,
				roles: { r: { scope: "folder", rules: [{ effect: "allow", permission: "folder:read" }] } },
			} as never,
		);
		const scopedText = diffLines(scoped, "a", "b").join("\n");
		expect(scopedText).toContain("scope: org → folder");
		expect(scopedText).toContain("where …");
		const reordered = diffPolicies(
			{
				resources: { p: { actions: ["a", "b"] } },
				roles: {
					r: {
						scope: "p",
						rules: [
							{ effect: "allow", permission: "p:a" },
							{ effect: "allow", permission: "p:b" },
						],
					},
				},
			} as never,
			{
				resources: { p: { actions: ["a", "b"] } },
				roles: {
					r: {
						scope: "p",
						rules: [
							{ effect: "allow", permission: "p:b" },
							{ effect: "allow", permission: "p:a" },
						],
					},
				},
			} as never,
		);
		expect(diffLines(reordered, "a", "b").join("\n")).toContain("rules reordered");
		const versions = diffPolicies(
			{ version: "1", resources: { org: { actions: ["read"] } }, roles: ONE_ROLE } as never,
			{ resources: { org: { actions: ["read"] } }, roles: ONE_ROLE } as never,
		);
		expect(diffLines(versions, "a", "b")).toContain("Version: 1 → (none)");
	});

	test("loads modules by the policy export, the default export or a named one", async () => {
		const dir = project({
			"named.mjs": `export const policy = ${JSON.stringify(POLICY)};`,
			"default.mjs": `export default ${JSON.stringify(POLICY)};`,
			"other.mjs": `export const staging = ${JSON.stringify(changed)};`,
			"typed.ts": `const policy: unknown = ${JSON.stringify(POLICY)};\nexport { policy };`,
		});
		expect((await run(["policy", "diff", "named.mjs", "default.mjs"], { cwd: dir })).code).toBe(0);
		expect((await run(["policy", "diff", "typed.ts", "named.mjs"], { cwd: dir })).code).toBe(0);
		const missing = await run(["policy", "diff", "named.mjs", "other.mjs"], { cwd: dir });
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain('has no "policy" or "default" export');
		const named = await run(["policy", "diff", "other.mjs", "other.mjs", "--export", "staging"], {
			cwd: dir,
		});
		expect(named.code).toBe(0);
	});

	test("refuses files that are missing, malformed or not a policy", async () => {
		const dir = project({
			"ok.json": POLICY,
			"bad.json": "{",
			"invalid.json": {
				resources: { project: { actions: [] } },
				roles: { r: { scope: "nowhere", rules: [] } },
			},
			"throws.mjs": "throw new Error('boom\\nsecond line');",
			"policy.yaml": "x: 1",
			"folder.json/x": "1",
			"weird.json": "[1,2]",
			"getter.mjs":
				"export const policy = { get resources() { throw new Error('inner detail'); }, roles: {} };",
		});
		const cases: [string, string][] = [
			["missing.json", "No policy file at missing.json"],
			["bad.json", "is not valid JSON"],
			["invalid.json", "is not a valid policy"],
			["throws.mjs", "Could not load throws.mjs; run it with Node to see why"],
			["policy.yaml", "use a .json"],
			["folder.json", "is not a file"],
			["weird.json", "is not a valid policy"],
			["getter.mjs", "getter.mjs is not a valid policy"],
		];
		for (const [file, message] of cases) {
			const result = await run(["policy", "diff", "ok.json", file], { cwd: dir });
			expect({ file, code: result.code }).toEqual({ file, code: 2 });
			expect(result.stderr).toContain(message);
		}
		expect(await loadPolicy("ok.json", dir)).toMatchObject({ version: "1.0.0" });
	});

	test("usage errors", async () => {
		expect((await run(["policy"])).code).toBe(2);
		expect((await run(["policy", "show"])).stderr).toContain("Unknown policy command show");
		expect((await run(["policy", "diff", "one.json"])).stderr).toContain("needs two policy files");
	});
});
