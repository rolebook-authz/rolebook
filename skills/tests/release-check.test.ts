import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve, sep } from "node:path";
import * as exportsModule from "../scripts/lib/exports.js";
import { BuildFailure, loadManifest, REPO_ROOT, SKILLS_ROOT } from "../scripts/lib/manifest.js";
import { METHOD_RULES, renderApiCheck } from "../scripts/lib/mentions.js";
import { publishedVersionSnapshot } from "../scripts/lib/requirements.js";
import {
	compileInstalledProject,
	resolveInstalled,
	selectVersion,
} from "../scripts/release-check.js";
import { type NpmReply, npmVersions, runReleaseCheck } from "./release-harness.js";

const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
const packages = manifest.requirements.map((requirement) => requirement.package);

/** Published versions that satisfy every range in the manifest, with a gap below the SQLite peers. */
function registry(packageName: string, extra: readonly string[] = []): NpmReply {
	const versions =
		packageName === "hono"
			? ["4.12.34", "5.0.5"]
			: ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.3.1", "2.0.0", "2.1.0"];
	return npmVersions([...versions, ...extra]);
}

test("one release check looks each package up once across the build and all three installs", async () => {
	const run = await runReleaseCheck((name) => registry(name));
	expect(run.lookups).toEqual([...packages, "hono"]);
	expect(run.lookups).toHaveLength(14);

	const requirementCounts = run.installs.map(
		(install) => packages.filter((name) => name in install.dependencies).length,
	);
	expect(requirementCounts).toEqual([13, 13, 12]);
	expect(new Set(run.installs.map((install) => install.dir)).size).toBe(3);
	expect(run.compiled).toEqual(run.installs.map((install) => install.dir));

	expect(Object.keys(run.receipt)).toEqual(["commit", "bundleVersion", "files", "resolved"]);
	const resolved = run.receipt.resolved as Record<string, unknown>;
	expect(Object.keys(resolved)).toEqual(packages);
	expect(resolved["@rolebook/teams"]).toEqual({ lowest: "1.1.0", highest: "1.3.1" });
}, 30_000);

test("each build and each install reads the declarations of its own packages once", async () => {
	const read = spyOn(exportsModule, "readPublicNames");
	try {
		const run = await runReleaseCheck((name) => registry(name));
		const roots = read.mock.calls.map(([root]) => root);
		const readsIn = (dir: string) => roots.filter((root) => root.includes(basename(dir)));
		const installed = run.installs.map((install) => readsIn(install.dir));
		expect(installed.map((reads) => reads.length)).toEqual([13, 13, 12]);
		for (const reads of installed) expect(new Set(reads).size).toBe(reads.length);
		// The first build and the PostgreSQL-only build read the workspace packages.
		expect(roots).toHaveLength(13 + 13 + 13 + 13 + 12);
	} finally {
		read.mockRestore();
	}
}, 30_000);

test("each install applies its own range, SQLite peer range and end of the range", async () => {
	const run = await runReleaseCheck((name) => registry(name));
	const chosen = (name: string) => run.installs.map((install) => install.dependencies[name]);
	expect(run.installs.map((install) => install.name)).toEqual([
		"rolebook-skills-lowest",
		"rolebook-skills-highest",
		"rolebook-skills-postgres-only",
	]);
	expect(chosen("@rolebook/better-auth")).toEqual(["1.3.0", "1.3.1", "1.2.0"]);
	expect(chosen("@rolebook/teams")).toEqual(["1.2.0", "1.3.1", "1.1.0"]);
	expect(chosen("@rolebook/sharing-sqlite")).toEqual(["2.0.0", "2.1.0", undefined]);
	expect(chosen("hono")).toEqual(["4.12.34", "5.0.5", "4.12.34"]);
}, 30_000);

test("a version published during a release check is used by the next one only", async () => {
	const core = "@rolebook/core";
	let published = false;
	const reply = (name: string): NpmReply => {
		const result = registry(name, published ? ["1.9.0"] : []);
		// The new version appears as soon as the build has read this package.
		if (name === core) published = true;
		return result;
	};
	const first = await runReleaseCheck(reply);
	const second = await runReleaseCheck(reply);
	const highest = (run: typeof first) => ({
		installed: run.installs[1]?.dependencies[core],
		receipt: (run.receipt.resolved as Record<string, { highest: string }>)[core]?.highest,
	});
	expect(highest(first)).toEqual({ installed: "1.3.1", receipt: "1.3.1" });
	expect(highest(second)).toEqual({ installed: "1.9.0", receipt: "1.9.0" });
	expect(second.lookups).toEqual(first.lookups);
}, 30_000);

const notFound: NpmReply = { exitCode: 1, stdout: "", stderr: "npm error code E404" };

test("an unpublished package is left out, and an unpublished hono stops the check", async () => {
	const sqlite = "@rolebook/sharing-sqlite";
	const run = await runReleaseCheck((name) => (name === sqlite ? notFound : registry(name)));
	expect(run.lookups).toEqual([...packages, "hono"]);
	expect(run.installs).toHaveLength(2);
	expect(run.installs.some((install) => sqlite in install.dependencies)).toBe(false);
	expect(run.receipt.resolved).not.toHaveProperty([sqlite]);
	await expect(
		runReleaseCheck((name) => (name === "hono" ? notFound : registry(name))),
	).rejects.toThrow("hono: hono is unpublished");
}, 30_000);

test("a malformed or failed lookup stops the check", async () => {
	const withReply = (reply: NpmReply) =>
		runReleaseCheck((name) => (name === "@rolebook/teams" ? reply : registry(name)));
	await expect(withReply({ exitCode: 0, stdout: "{}", stderr: "" })).rejects.toThrow(
		"npm view versions JSON was not a string or an array of strings",
	);
	await expect(withReply({ exitCode: 0, stdout: "not json", stderr: "" })).rejects.toThrow(
		BuildFailure,
	);
	await expect(withReply({ exitCode: 1, stdout: "", stderr: "ECONNRESET" })).rejects.toThrow(
		"ECONNRESET: npm view failed with status 1",
	);
});

test("a snapshot repeats lists and unpublished answers but not failures", async () => {
	let calls = 0;
	const lookup = publishedVersionSnapshot(async (name) => {
		calls += 1;
		if (name === "flaky" && calls === 1) throw new BuildFailure(name, "npm view failed");
		return name === "missing" ? "unpublished" : ["1.0.0"];
	});
	await expect(lookup("flaky")).rejects.toThrow(BuildFailure);
	expect(await lookup("flaky")).toEqual(["1.0.0"]);
	expect(await lookup("flaky")).toEqual(["1.0.0"]);
	expect(await lookup("missing")).toBe("unpublished");
	expect(await lookup("missing")).toBe("unpublished");
	expect(calls).toBe(3);
});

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
