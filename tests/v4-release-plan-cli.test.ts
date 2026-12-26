import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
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

test.each([
	["a new folder in Git data", ".git/new-dir", "must not hold Git data"],
	["a new folder behind a link to Git data", "gitlink/new-dir", "must not hold Git data"],
	["a new Git folder in any letter case", "nonexistent/.GIT/foo", "must not hold Git data"],
	["a dangling link", "dangling", "must not be a symbolic link"],
	["a folder behind a dangling link", "dangling/out", "is not a folder"],
	["a folder behind a link through a file", "through-file/out", "is not a folder"],
	["a link to an earlier output", "output-link", "must not be a symbolic link"],
	["a link to the checkout", "checkout-link", "must not be a symbolic link"],
	["a file", "package.json", "is not a folder"],
	["a folder inside a file", "package.json/out", "is not a folder"],
])("prepare refuses --out set to %s and changes nothing", (name, out, message) => {
	const root = checkout(name.replaceAll(" ", "-"));
	mkdirSync(join(root, "earlier"));
	writeFileSync(join(root, "earlier/release-plan.json"), "{}");
	const links = {
		gitlink: ".git",
		dangling: "missing",
		"through-file": "package.json/sub",
		"output-link": "earlier",
		"checkout-link": ".",
	};
	for (const [link, target] of Object.entries(links)) symlinkSync(target, join(root, link));
	const listing = () => [root, join(root, ".git")].map((folder) => readdirSync(folder).sort());
	const before = listing();
	const manifest = readFileSync(join(root, "package.json"), "utf8");
	const result = prepare(root, out);
	expect(listing()).toEqual(before);
	for (const link of Object.keys(links))
		expect(lstatSync(join(root, link)).isSymbolicLink()).toBe(true);
	expect(readFileSync(join(root, "earlier/release-plan.json"), "utf8")).toBe("{}");
	expect(readFileSync(join(root, "package.json"), "utf8")).toBe(manifest);
	expect(existsSync(join(root, "packages/one/index.ts"))).toBe(true);
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("release plan refused:");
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

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const emptyPlan = {
	schemaVersion: 1,
	staged: false,
	seesRoot: true,
	releases: [] as unknown[],
	sourceCommit: "a".repeat(40),
};

const fullPlan = {
	...emptyPlan,
	releases: [
		{
			name: "@rolebook/one",
			directory: "packages/one",
			type: "patch",
			oldVersion: "1.0.0",
			newVersion: "1.0.1",
			explicit: true,
			initial: false,
			changesetIds: ["one"],
			peerUpdates: {},
		},
	],
	patchSha256: digest("old patch"),
	artifacts: [
		{ name: "@rolebook/one", sha256: digest("old"), ranges: {}, file: "tarballs/old.tgz" },
	],
};

/** Writes what an earlier `prepare` with one release leaves behind. */
function seedOutput(out: string) {
	mkdirSync(join(out, "tarballs"), { recursive: true });
	writeFileSync(join(out, "release-plan.json"), JSON.stringify(fullPlan));
	writeFileSync(join(out, "release.patch"), "old patch");
	writeFileSync(join(out, "tarballs/old.tgz"), "old");
}

/** Every path below `folder` with its content or link target. */
function snapshot(folder: string): string[] {
	return readdirSync(folder)
		.sort()
		.flatMap((name) => {
			const path = join(folder, name);
			const entry = lstatSync(path);
			if (entry.isSymbolicLink()) return [`${path} -> ${readlinkSync(path)}`];
			if (entry.isDirectory()) return [`${path}/`, ...snapshot(path)];
			return [`${path}: ${readFileSync(path, "utf8")}`];
		});
}

test.each([
	["with a release", seedOutput],
	[
		"without releases",
		(out: string) => {
			mkdirSync(out);
			writeFileSync(join(out, "release-plan.json"), JSON.stringify(emptyPlan));
		},
	],
	["that is empty", (out: string) => mkdirSync(out)],
])("prepare still replaces an earlier output folder %s", (name, seed) => {
	const root = checkout(`earlier-output-${name.replaceAll(" ", "-")}`);
	const out = join(root, "release-prep");
	seed(out);
	const result = prepare(root, "release-prep");
	expect(existsSync(out)).toBe(false);
	// The fixture is uncommitted, so the next step refuses it.
	expect(result.stderr).toContain("uncommitted or untracked changes");
});

test.each([
	["the plan and an empty tarballs folder", true],
	["only the plan", false],
])("prepare resumes a removal that left %s", (name, tarballs) => {
	const root = checkout(`resume-${name.replaceAll(" ", "-")}`);
	const out = join(root, "release-prep");
	seedOutput(out);
	rmSync(join(out, "release.patch"));
	rmSync(join(out, "tarballs"), { recursive: true });
	if (tarballs) mkdirSync(join(out, "tarballs"));
	const result = prepare(root, "release-prep");
	expect(existsSync(out)).toBe(false);
	expect(result.stderr).toContain("uncommitted or untracked changes");
});

// Stops the command just before it removes STOP_AT inside release-prep.
const stopRemoval = `import { mock } from "bun:test";
import * as fs from "node:fs";
const real = { ...fs };
const stopBefore = (remove) => (path, ...options) => {
	if (String(path).endsWith(process.env.STOP_AT)) process.exit(9);
	return remove(path, ...options);
};
mock.module("node:fs", () => ({
	...real,
	rmSync: stopBefore(real.rmSync),
	rmdirSync: stopBefore(real.rmdirSync),
}));
`;

test.each([
	["/tarballs/old.tgz", ["release-plan.json", "release.patch", "tarballs", "tarballs/old.tgz"]],
	["/release.patch", ["release-plan.json", "release.patch", "tarballs"]],
	["/tarballs", ["release-plan.json", "tarballs"]],
	["/release-plan.json", ["release-plan.json"]],
	["/release-prep", []],
])("prepare can be repeated when it stops before removing %s", (stopAt, left) => {
	const root = checkout(`stopped${stopAt.replaceAll("/", "-")}`);
	const out = join(root, "release-prep");
	seedOutput(out);
	const preload = join(root, "stop-removal.ts");
	writeFileSync(preload, stopRemoval);
	const stopped = spawnSync(
		process.execPath,
		[
			"--preload",
			preload,
			join(root, ".github/scripts/release-plan-cli.ts"),
			"prepare",
			"--out",
			"release-prep",
		],
		{ cwd: root, encoding: "utf8", env: { ...process.env, STOP_AT: stopAt } },
	);
	expect(stopped.status).toBe(9);
	expect((readdirSync(out, { recursive: true }) as string[]).sort()).toEqual(left);
	const result = prepare(root, "release-prep");
	expect(existsSync(out)).toBe(false);
	expect(result.stderr).toContain("uncommitted or untracked changes");
});

const write = (path: string, text: string) => (out: string) => writeFileSync(join(out, path), text);
const writePlan = (plan: unknown) => write("release-plan.json", JSON.stringify(plan));
const [artifact] = fullPlan.artifacts;
/** Leaves `plan` alone in --out, so only the plan itself can cause the refusal. */
const onlyPlan = (plan: unknown) => (out: string) => {
	rmSync(join(out, "release.patch"));
	rmSync(join(out, "tarballs"), { recursive: true });
	writePlan(plan)(out);
};

const unsafeOutputs: [string, (out: string) => void, string][] = [
	[
		"a folder as the plan",
		(out) => {
			rmSync(join(out, "release-plan.json"));
			mkdirSync(join(out, "release-plan.json"));
		},
		"it is not a regular file",
	],
	[
		"a dangling link as the plan",
		(out) => {
			rmSync(join(out, "release-plan.json"));
			symlinkSync("missing.json", join(out, "release-plan.json"));
		},
		"it is not a regular file",
	],
	[
		"a link to a valid plan",
		(out) => {
			renameSync(join(out, "release-plan.json"), join(out, "../valid-plan.json"));
			symlinkSync("../valid-plan.json", join(out, "release-plan.json"));
		},
		"it is not a regular file",
	],
	["a plan with invalid JSON", write("release-plan.json", "{"), "it is not readable JSON"],
	["a plan that is a list", writePlan([]), "it is not an object"],
	["a plan that is an empty object", writePlan({}), "schemaVersion must be 1"],
	["a plan without staged", writePlan({ ...fullPlan, staged: undefined }), "staged must be"],
	["a plan without seesRoot", writePlan({ ...fullPlan, seesRoot: undefined }), "seesRoot must be"],
	["a plan with a short commit", writePlan({ ...fullPlan, sourceCommit: "abc" }), "sourceCommit"],
	["a plan without releases", writePlan({ ...fullPlan, releases: undefined }), "releases must be"],
	["a plan with a bad patch digest", writePlan({ ...fullPlan, patchSha256: "x" }), "patchSha256"],
	["a plan without artifacts", writePlan({ ...fullPlan, artifacts: undefined }), "artifacts must"],
	[
		"a plan with an unknown artifact",
		writePlan({ ...fullPlan, artifacts: [{ ...artifact, name: "@rolebook/two" }] }),
		"each artifact must belong to one release",
	],
	[
		"a plan with an escaping artifact",
		writePlan({ ...fullPlan, artifacts: [{ ...artifact, file: "tarballs/../old.tgz" }] }),
		"must be a .tgz file directly in tarballs",
	],
	[
		"a plan listing one tarball twice",
		writePlan({
			...fullPlan,
			releases: [...fullPlan.releases, { ...fullPlan.releases[0], name: "@rolebook/two" }],
			artifacts: [artifact, { ...artifact, name: "@rolebook/two" }],
		}),
		"is listed twice",
	],
	[
		"only an empty plan that has a patch digest",
		onlyPlan({ ...emptyPlan, patchSha256: "x" }),
		"patchSha256 must not be set",
	],
	[
		"only an empty plan that has artifacts",
		onlyPlan({ ...emptyPlan, artifacts: [artifact] }),
		"artifacts must be empty",
	],
	[
		"only a plan without a patch digest",
		onlyPlan({ ...fullPlan, patchSha256: undefined }),
		"patchSha256 must be a SHA-256 digest",
	],
	["a refused plan", writePlan({ ...fullPlan, refused: "defer: later" }), "refused must not be"],
	[
		"only a refused empty plan",
		onlyPlan({ ...emptyPlan, refused: "defer: later" }),
		"refused must not be",
	],
	[
		"a release that has only a name",
		writePlan({ ...fullPlan, releases: [{ name: "@rolebook/one" }] }),
		"missing or invalid directory",
	],
	...(
		[
			["directory", ""],
			["oldVersion", 1],
			["newVersion", ""],
			["type", "huge"],
			["explicit", "yes"],
			["initial", undefined],
			["changesetIds", [1]],
			["peerUpdates", { "@rolebook/core": 1 }],
		] as const
	).map(([field, value]): [string, (out: string) => void, string] => [
		`a release with a bad ${field}`,
		writePlan({ ...fullPlan, releases: [{ ...fullPlan.releases[0], [field]: value }] }),
		`missing or invalid ${field}`,
	]),
	[
		"an artifact without ranges",
		writePlan({ ...fullPlan, artifacts: [{ ...artifact, ranges: undefined }] }),
		"must have ranges",
	],
	["an unrelated file", write("work.ts", "work"), "work.ts does not belong"],
	["an unrelated folder", (out) => mkdirSync(join(out, "src")), "src does not belong"],
	["a plan without releases beside artifacts", writePlan(emptyPlan), "does not belong"],
	["a changed patch", write("release.patch", "edited"), "release.patch does not match"],
	[
		"a linked patch",
		(out) => {
			renameSync(join(out, "release.patch"), join(out, "../moved.patch"));
			symlinkSync("../moved.patch", join(out, "release.patch"));
		},
		"release.patch does not belong",
	],
	[
		"a linked tarballs folder",
		(out) => {
			renameSync(join(out, "tarballs"), join(out, "../moved-tarballs"));
			symlinkSync("../moved-tarballs", join(out, "tarballs"));
		},
		"tarballs does not belong",
	],
	["another file type in tarballs", write("tarballs/notes.txt", "notes"), "notes.txt does not"],
	["an unlisted tarball", write("tarballs/new.tgz", "new"), "new.tgz does not belong"],
	["a changed tarball", write("tarballs/old.tgz", "edited"), "old.tgz does not match"],
	["a folder in tarballs", (out) => mkdirSync(join(out, "tarballs/sub")), "sub does not belong"],
	[
		"a linked tarball",
		(out) => {
			renameSync(join(out, "tarballs/old.tgz"), join(out, "../moved.tgz"));
			symlinkSync("../../moved.tgz", join(out, "tarballs/old.tgz"));
		},
		"old.tgz does not belong",
	],
];

test.each(unsafeOutputs)(
	"prepare refuses an output folder with %s and deletes nothing",
	(name, change, message) => {
		const root = checkout(`unsafe-${name.replaceAll(" ", "-")}`);
		// Prove that the first check refuses, before the script runs.
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ scripts: { "verify:docs": "touch verified" } }),
		);
		const out = join(root, "release-prep");
		seedOutput(out);
		change(out);
		const before = snapshot(root);
		const result = prepare(root, "release-prep");
		expect(snapshot(root)).toEqual(before);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("release plan refused:");
		expect(result.stderr).toContain(message);
	},
);

test.each([
	[
		"adds a file to it",
		'writeFileSync("release-prep/work.ts", "work");',
		"release-prep/work.ts",
		"work.ts does not belong",
	],
	[
		"replaces it with a link",
		'renameSync("release-prep", "moved"); writeFileSync("moved/work.ts", "work"); symlinkSync("moved", "release-prep");',
		"moved/work.ts",
		"must not be a symbolic link",
	],
])("prepare checks --out again when verify:docs %s", (name, change, sentinel, message) => {
	const root = checkout(`during-verify-${name.replaceAll(" ", "-")}`);
	writeFileSync(
		join(root, "change.ts"),
		`import { renameSync, symlinkSync, writeFileSync } from "node:fs";\n${change}\n`,
	);
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ scripts: { "verify:docs": "bun change.ts" } }),
	);
	seedOutput(join(root, "release-prep"));
	const result = prepare(root, "release-prep");
	expect(readFileSync(join(root, sentinel), "utf8")).toBe("work");
	// The generated files stay as well: a refusal removes nothing at all.
	expect(readFileSync(join(root, "release-prep/release-plan.json"), "utf8")).toBe(
		JSON.stringify(fullPlan),
	);
	expect(readFileSync(join(root, "release-prep/release.patch"), "utf8")).toBe("old patch");
	expect(readFileSync(join(root, "release-prep/tarballs/old.tgz"), "utf8")).toBe("old");
	expect(result.status).not.toBe(0);
	expect(result.stderr).toContain("release plan refused:");
	expect(result.stderr).toContain(message);
});
