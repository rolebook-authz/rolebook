import { afterAll, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SOURCE = "src/internal/authoring-introspector.ts";
const SCRIPT = "verification/authoring/operator-omissions.ts";
const COPIED = [
	"src",
	"typecheck",
	"verification",
	"tests/v4-authoring-introspector.test.ts",
	"package.json",
	"tsconfig.json",
	"bunfig.toml",
];

const copies: string[] = [];
afterAll(() => Promise.all(copies.map((copy) => rm(copy, { recursive: true, force: true }))));

/** Runs the mutation check in a disposable copy whose offered list was weakened first. */
async function checkWeakened(entry: string, weakened: string) {
	const copy = await mkdtemp(join(tmpdir(), "rolebook-weakened-operators-"));
	copies.push(copy);
	for (const path of COPIED) await cp(join(ROOT, path), join(copy, path), { recursive: true });
	await symlink(join(ROOT, "node_modules"), join(copy, "node_modules"), "dir");
	const source = await readFile(join(copy, SOURCE), "utf8");
	expect(source.split(entry)).toHaveLength(2);
	await writeFile(join(copy, SOURCE), source.replace(entry, weakened));
	const child = Bun.spawn([process.execPath, SCRIPT], {
		cwd: copy,
		env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	return { stdout, stderr, exitCode };
}

// Each would survive a check that rebuilds the list from the quoted strings it finds.
const CONTROLS: readonly (readonly [string, string, string])[] = [
	["a widened entry", '\t"equals",\n', '\t"equals" as ValueOperator,\n'],
	["a commented-out entry", '\t"lessThanOrEqual",\n', '\t// "lessThanOrEqual",\n'],
	[
		"a spread of ValueOperator[]",
		'\t"greaterThanOrEqual",\n',
		'\t"greaterThanOrEqual",\n\t...([] as readonly ValueOperator[]),\n',
	],
];

for (const [name, entry, weakened] of CONTROLS)
	test(`the operator mutation check refuses ${name}`, async () => {
		const { stdout, stderr, exitCode } = await checkWeakened(entry, weakened);
		const found = weakened.trim().split("\n").at(-1)?.trim();
		expect(stderr).toContain(
			`error: ${SOURCE}: the offered list may hold only double-quoted operators, found: ${found}`,
		);
		expect(stdout).toBe("");
		expect(exitCode).toBe(1);
	}, 60_000);
