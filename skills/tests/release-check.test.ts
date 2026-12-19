import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { BuildFailure, REPO_ROOT } from "../scripts/lib/manifest.js";
import { METHOD_RULES, renderApiCheck } from "../scripts/lib/mentions.js";
import {
	compileInstalledProject,
	resolveInstalled,
	selectVersion,
} from "../scripts/release-check.js";

test("the release install intersects the companion range with the SQLite peer constraint only when needed", () => {
	const versions = ["2.0.0", "1.3.1", "1.2.0", "1.3.0"];
	const range = ">=1.2.0 <2.0.0";
	const sqlite = ">=1.3.0 <2.0.0";
	expect(selectVersion("companion", versions, range, "lowest")).toBe("1.2.0");
	expect(selectVersion("companion", versions, range, "lowest", sqlite)).toBe("1.3.0");
	expect(selectVersion("companion", versions, range, "highest", sqlite)).toBe("1.3.1");
	expect(() => selectVersion("companion", ["1.2.0"], range, "lowest", sqlite)).toThrow(
		BuildFailure,
	);
	expect(() => selectVersion("companion", versions, range, "highest", ">=2.0.0 <3.0.0")).toThrow(
		BuildFailure,
	);
});

test("type-only bun-types resolves inside the install", () => {
	const dir = mkdtempSync(resolve(tmpdir(), "rolebook-skills-bun-types-"));
	const typesRoot = resolve(dir, "node_modules/bun-types");
	const demoRoot = resolve(dir, "node_modules/demo");
	try {
		mkdirSync(typesRoot, { recursive: true });
		mkdirSync(demoRoot, { recursive: true });
		writeFileSync(
			resolve(typesRoot, "package.json"),
			`${JSON.stringify({ name: "bun-types", version: "1.4.3", types: "./index.d.ts" })}\n`,
		);
		writeFileSync(resolve(typesRoot, "index.d.ts"), "export {};\n");
		writeFileSync(
			resolve(demoRoot, "package.json"),
			`${JSON.stringify({ name: "demo", version: "1.0.0", main: "./index.js" })}\n`,
		);
		writeFileSync(resolve(demoRoot, "index.js"), "export {};\n");

		const types = realpathSync(resolveInstalled("bun-types", dir));
		expect([
			realpathSync(resolve(typesRoot, "package.json")),
			realpathSync(resolve(typesRoot, "index.d.ts")),
		]).toContain(types);
		expect(realpathSync(resolveInstalled("demo", dir))).toBe(
			realpathSync(resolve(demoRoot, "index.js")),
		);

		const installed = resolveInstalled("bun-types", REPO_ROOT);
		expect(realpathSync(installed).startsWith(`${realpathSync(REPO_ROOT)}${sep}`)).toBe(true);
		expect(resolveInstalled("typescript", REPO_ROOT)).toBe(
			Bun.resolveSync("typescript", REPO_ROOT),
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("isolated installs compile lifecycle method assertions", () => {
	const rule = METHOD_RULES.find(
		(item) =>
			item.name === "resourceMovedInTransaction" && item.typeName === "PostgresSharingAdapter",
	);
	if (!rule) throw new Error("resourceMovedInTransaction rule is missing");
	const source = renderApiCheck([rule]);
	const missing = adapterInstall(false);
	const present = adapterInstall(true);
	try {
		expect(() => compileInstalledProject(missing, source)).toThrow();
		compileInstalledProject(present, source);
	} finally {
		rmSync(missing, { recursive: true, force: true });
		rmSync(present, { recursive: true, force: true });
	}
});

function adapterInstall(declareMove: boolean): string {
	const dir = mkdtempSync(resolve(tmpdir(), "rolebook-skills-methods-"));
	const pkg = resolve(dir, "node_modules/@rolebook/sharing-postgres");
	mkdirSync(pkg, { recursive: true });
	symlinkSync(resolve(REPO_ROOT, "node_modules/bun-types"), resolve(dir, "node_modules/bun-types"));
	writeFileSync(
		resolve(pkg, "package.json"),
		`${JSON.stringify({
			name: "@rolebook/sharing-postgres",
			version: "0.1.0",
			types: "./index.d.ts",
			exports: { ".": { types: "./index.d.ts", import: "./index.d.ts" } },
		})}\n`,
	);
	const method = declareMove ? "\n\tresourceMovedInTransaction(): void;" : "";
	writeFileSync(
		resolve(pkg, "index.d.ts"),
		`export interface PostgresSharingAdapter {\n\tinitializeResource(): void;${method}\n}\n`,
	);
	return dir;
}

test("a type-only types entry outside the install is rejected", () => {
	const dir = mkdtempSync(resolve(tmpdir(), "rolebook-skills-bun-types-"));
	const outside = resolve(tmpdir(), `rolebook-outside-${dir.split(sep).pop()}.d.ts`);
	try {
		const typesRoot = resolve(dir, "node_modules/bun-types");
		mkdirSync(typesRoot, { recursive: true });
		writeFileSync(outside, "export {};\n");
		writeFileSync(
			resolve(typesRoot, "package.json"),
			`${JSON.stringify({ name: "bun-types", types: outside })}\n`,
		);
		expect(() => resolveInstalled("bun-types", dir)).toThrow(BuildFailure);
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(outside, { force: true });
	}
});
