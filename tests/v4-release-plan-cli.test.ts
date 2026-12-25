import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const source = join(import.meta.dir, "..");
const parent = mkdtempSync(join(tmpdir(), "rolebook-release-out-"));
afterAll(() => rmSync(parent, { recursive: true, force: true }));

/** A small checkout with its own copy of the command, so a wrong deletion stays in `parent`. */
function checkout(name: string) {
	const root = join(parent, name, "checkout");
	mkdirSync(join(root, "packages/one"), { recursive: true });
	for (const folder of [".github/scripts", "scripts"])
		cpSync(join(source, folder), join(root, folder), { recursive: true });
	symlinkSync(join(source, "node_modules"), join(root, "node_modules"));
	writeFileSync(join(root, "package.json"), '{ "scripts": { "verify:docs": "true" } }\n');
	writeFileSync(join(root, "packages/one/index.ts"), "export {};\n");
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "package.json", "packages"], { cwd: root });
	return root;
}

function prepare(root: string, out: string) {
	return spawnSync(
		process.execPath,
		[join(root, ".github/scripts/release-plan-cli.ts"), "prepare", "--out", out],
		{ cwd: root, encoding: "utf8" },
	);
}

test.each([
	["the checkout", ".", "must not contain the checkout"],
	["its parent", "..", "must not contain the checkout"],
	["a source folder", "packages", "is not empty and holds no release-plan.json"],
	["a folder inside one", "packages/one", "is not empty and holds no release-plan.json"],
	["Git data", ".git", "must not hold Git data"],
])("prepare refuses --out set to %s and deletes nothing", (name, out, message) => {
	const root = checkout(name.replaceAll(" ", "-"));
	const result = prepare(root, out);
	expect(existsSync(join(root, "packages/one/index.ts"))).toBe(true);
	expect(existsSync(join(root, ".git/HEAD"))).toBe(true);
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain(message);
});

test("prepare keeps uncommitted work and another checkout", () => {
	const root = checkout("uncommitted");
	mkdirSync(join(root, "packages/new"));
	writeFileSync(join(root, "packages/new/work.ts"), "export {};\n");
	const other = checkout("main-checkout");
	for (const [out, kept] of [
		["packages/new", join(root, "packages/new/work.ts")],
		[other, join(other, "packages/one/index.ts")],
	] as const) {
		const result = prepare(root, out);
		expect(existsSync(kept)).toBe(true);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("is not empty and holds no release-plan.json");
	}
});

test("prepare still replaces an earlier output folder", () => {
	const root = checkout("earlier-output");
	mkdirSync(join(root, "release-prep"));
	writeFileSync(join(root, "release-prep/release-plan.json"), "{}");
	writeFileSync(join(root, "release-prep/old.tgz"), "old");
	const result = prepare(root, "release-prep");
	expect(existsSync(join(root, "release-prep/old.tgz"))).toBe(false);
	// The fixture is uncommitted, so the next step refuses it.
	expect(result.stderr).toContain("uncommitted or untracked changes");
});
