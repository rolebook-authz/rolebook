import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PlannedRelease } from "../.github/scripts/npm-publish";
import {
	assertStableVersions,
	maxBody,
	publishWave,
	runLink,
	type WaveRelease,
	waveRelease,
	waveTag,
} from "../scripts/release/github";
import { system } from "../scripts/release/io";
import { core } from "../scripts/release/policy";

// Each test starts dozens of Git processes, which can be slow on a busy machine.
setDefaultTimeout(30_000);

const date = "2026-01-10";
const originalSystem = { ...system };
const originalChecker = process.env.ROLEBOOK_PUBLIC_CHECK;
type Release = {
	tag_name: string;
	name: string;
	body: string;
	draft: boolean;
	prerelease: boolean;
	assets: unknown[];
};
let home: string;
let dir: string;
let calls: string[][];
let scans: { mode: string; input: string }[];
let releases: Release[];
let latest: string | undefined;
// What `gh release create` does: publish, fail before publishing, or publish and then fail.
let outcome: "ok" | "refused" | "lost";
let warn: ReturnType<typeof spyOn>;
let log: ReturnType<typeof spyOn>;

// Only gh and the public checker are simulated. Git runs against a local origin.
const shell = (...args: string[]) =>
	execFileSync(
		"git",
		[
			"user.name=Test",
			"user.email=test@example.test",
			"commit.gpgsign=false",
			"tag.gpgsign=false",
			"core.hooksPath=/dev/null",
		]
			.flatMap((setting) => ["-c", setting])
			.concat(args),
		{ cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
	).trim();
function commit(files: Record<string, string>) {
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	shell("add", "-A");
	shell("commit", "--allow-empty", "-q", "-m", "change");
	return shell("rev-parse", "HEAD");
}
function pushTag(name: string, sha: string, annotated = true) {
	shell("tag", ...(annotated ? ["-a", "-m", name] : []), name, sha);
	shell("push", "-q", "origin", `refs/tags/${name}`);
}
const failure = (stderr: string) => Object.assign(new Error("gh failed"), { status: 1, stderr });
function gh(args: string[], input: string) {
	calls.push(args);
	const option = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
	if (args[0] === "release" && args[1] === "create") {
		if (outcome === "refused") throw failure("HTTP 502");
		releases.push({
			tag_name: args[2] ?? "",
			name: option("--title"),
			body: input,
			draft: false,
			prerelease: false,
			assets: [],
		});
		if (outcome === "lost") throw failure("unexpected EOF");
		return "";
	}
	if (args.includes(`repos/${core}/releases?per_page=100`)) {
		expect(args).toContain("--paginate");
		// Keep the match off the first page.
		return JSON.stringify([[], releases]);
	}
	if (args.includes(`repos/${core}/releases/latest`)) {
		if (latest === undefined) throw failure("gh: Not Found (HTTP 404)");
		return JSON.stringify({ tag_name: latest });
	}
	throw new Error(args.join(" "));
}
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "release-github-"));
	dir = join(home, "rolebook");
	mkdirSync(dir);
	execFileSync("git", ["init", "-q", "--bare", join(home, "origin.git")]);
	shell("init", "-q", "-b", "main");
	shell("remote", "add", "origin", join(home, "origin.git"));
	calls = [];
	scans = [];
	releases = [];
	latest = undefined;
	outcome = "ok";
	process.env.ROLEBOOK_PUBLIC_CHECK = "checker";
	system.execFileSync = ((
		tool: string,
		args: string[],
		options: Parameters<typeof execFileSync>[2] & { input?: string },
	) => {
		if (tool === "gh") return gh(args, options.input ?? "");
		if (tool === "checker") {
			scans.push({ mode: args[0] ?? "", input: options.input ?? "" });
			return "";
		}
		return execFileSync(tool, args, options);
	}) as typeof system.execFileSync;
	warn = spyOn(console, "warn").mockImplementation(() => undefined);
	log = spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(() => {
	warn.mockRestore();
	log.mockRestore();
	Object.assign(system, originalSystem);
	if (originalChecker === undefined) delete process.env.ROLEBOOK_PUBLIC_CHECK;
	else process.env.ROLEBOOK_PUBLIC_CHECK = originalChecker;
	rmSync(home, { recursive: true, force: true });
});

const planned = (
	name: string,
	type: string,
	oldVersion: string,
	newVersion: string,
	changesetIds: string[],
	extra: Partial<PlannedRelease> = {},
): PlannedRelease => ({
	name: `@rolebook/${name}`,
	directory: `packages/${name}`,
	type,
	oldVersion,
	newVersion,
	changesetIds,
	...extra,
});
const mixed = [
	planned("core", "minor", "1.0.0", "1.1.0", ["shared"], { directory: "." }),
	planned("teams", "patch", "1.2.0", "1.2.1", []),
	planned("fresh", "none", "1.0.0", "1.0.0", ["first"], { initial: true }),
	planned("sharing-sqlite", "major", "1.2.1", "2.0.0", ["shared", "breaking"]),
];
async function mixedWave() {
	const sha = commit({
		".changeset/shared.md": `---\n"@rolebook/core": minor\n"@rolebook/sharing-sqlite": patch\n---\n\nShared note.\n\nDocs updated: the guide covers it.\n  Skills unchanged: setup steps are identical.\n`,
		".changeset/first.md": `---\n'@rolebook/fresh': none\n---\n\ninitial: Publish the selected 1.0.0.\n`,
		".changeset/breaking.md": `---\n"@rolebook/sharing-sqlite": major\n---\n\nBreaking note with inline Docs unchanged: text.\n\nDocs unchanged: internal change only.\nSkills unchanged: nothing to do.\n\nLast paragraph.\n`,
	});
	const releaseRecord = commit({
		"CHANGELOG.md": "Do not copy this text.",
		"packages/teams/CHANGELOG.md": "Do not copy this text.",
		"packages/sharing-sqlite/CHANGELOG.md": "Do not copy this text.",
	});
	return await waveRelease(dir, {
		plan: { schemaVersion: 1, releases: mixed },
		date,
		sha,
		releaseRecord,
		runUrl: runLink("10"),
	});
}

test("release notes come from the source changesets, with breaking changes first", async () => {
	const { title, tag, body, sha, releaseRecord } = await mixedWave();
	const repo = `https://github.com/${core}`;
	const changelog = `${repo}/blob/${releaseRecord}`;
	expect(tag).toBe(`npm-${date}-${sha.slice(0, 12)}`);
	expect(title).toBe(`Rolebook npm packages ${date}`);
	expect(body).toBe(`| Package | From | To | Change | Changelog |
| --- | --- | --- | --- | --- |
| \`@rolebook/sharing-sqlite\` | 1.2.1 | 2.0.0 | major | [Changelog](${changelog}/packages/sharing-sqlite/CHANGELOG.md) |
| \`@rolebook/core\` | 1.0.0 | 1.1.0 | minor | [Changelog](${changelog}/CHANGELOG.md) |
| \`@rolebook/teams\` | 1.2.0 | 1.2.1 | patch | [Changelog](${changelog}/packages/teams/CHANGELOG.md) |
| \`@rolebook/fresh\` | unpublished | 1.0.0 | initial | — |

## Changes

### \`@rolebook/sharing-sqlite\` 2.0.0 (major)

Breaking note with inline Docs unchanged: text.


Last paragraph.

### \`@rolebook/sharing-sqlite\` 2.0.0 (patch), \`@rolebook/core\` 1.1.0 (minor)

Shared note.

Docs updated: the guide covers it.

### \`@rolebook/fresh\` 1.0.0 (initial)

Publish the selected 1.0.0.

### Dependency-only updates

- \`@rolebook/teams\` 1.2.0 to 1.2.1

## Provenance

- Source commit: [${sha}](${repo}/commit/${sha})
- Release record: [${releaseRecord}](${repo}/commit/${releaseRecord})
- Publish workflow: [GitHub Actions run](${repo}/actions/runs/10)`);
});

test("mixed-bump changesets preserve YAML comments and ignore metadata", async () => {
	const sha = commit({
		".changeset/comment.md": `---\n"@rolebook/core": patch # small fix\n---\n\nPatch with comment.\n`,
		".changeset/meta.md": `---\n"@rolebook/core": major\n_:\n  "@rolebook/core": patch\n---\n\nMajor with metadata.\n`,
	});
	const { body } = await waveRelease(dir, {
		plan: {
			schemaVersion: 1,
			releases: [
				planned("core", "major", "1.0.0", "2.0.0", ["comment", "meta"], { directory: "." }),
			],
		},
		date,
		sha,
		releaseRecord: sha,
		runUrl: runLink("10"),
	});
	const majorHeading = "### `@rolebook/core` 2.0.0 (major)";
	const patchHeading = "### `@rolebook/core` 2.0.0 (patch)";
	expect(body).toContain(`${majorHeading}\n\nMajor with metadata.`);
	expect(body).toContain(`${patchHeading}\n\nPatch with comment.`);
	expect(body.indexOf(majorHeading)).toBeLessThan(body.indexOf(patchHeading));
});

test("0.x minor releases are ordered ahead of non-breaking changes", async () => {
	const sha = commit({
		".changeset/core-minor.md": `---\n"@rolebook/core": minor\n---\n\nCompatible feature.\n`,
		".changeset/preview-minor.md": `---\n"@rolebook/preview": minor\n---\n\nBreaking 0.x change.\n`,
		".changeset/patcher-patch.md": `---\n"@rolebook/patcher": patch\n---\n\nSmall fix.\n`,
	});
	const { body } = await waveRelease(dir, {
		plan: {
			schemaVersion: 1,
			releases: [
				planned("core", "minor", "1.0.0", "1.1.0", ["core-minor"], { directory: "." }),
				planned("preview", "minor", "0.1.0", "0.2.0", ["preview-minor"]),
				planned("patcher", "patch", "0.1.0", "0.1.1", ["patcher-patch"]),
			],
		},
		date,
		sha,
		releaseRecord: sha,
		runUrl: runLink("10"),
	});
	const previewRow = "| `@rolebook/preview` | 0.1.0 | 0.2.0 | minor |";
	const coreRow = "| `@rolebook/core` | 1.0.0 | 1.1.0 | minor |";
	const patcherRow = "| `@rolebook/patcher` | 0.1.0 | 0.1.1 | patch |";
	const previewHeading = "### `@rolebook/preview` 0.2.0 (minor)";
	const coreHeading = "### `@rolebook/core` 1.1.0 (minor)";
	const patcherHeading = "### `@rolebook/patcher` 0.1.1 (patch)";
	for (const expected of [
		previewRow,
		coreRow,
		patcherRow,
		previewHeading,
		coreHeading,
		patcherHeading,
	])
		expect(body).toContain(expected);
	expect(body.indexOf(previewRow)).toBeLessThan(body.indexOf(coreRow));
	expect(body.indexOf(coreRow)).toBeLessThan(body.indexOf(patcherRow));
	expect(body.indexOf(previewHeading)).toBeLessThan(body.indexOf(coreHeading));
	expect(body.indexOf(coreHeading)).toBeLessThan(body.indexOf(patcherHeading));
});

test("missing changesets, mismatched bumps and missing commits fail", async () => {
	const sha = commit({
		".changeset/other.md": `---\n"@rolebook/other": patch\n---\n\nOther package.\n`,
		".changeset/none-bump.md": `---\n"@rolebook/core": none\n---\n\nNo bump.\n`,
		".changeset/initial-bump.md": `---\n"@rolebook/fresh": patch\n---\n\ninitial: Wrong bump.\n`,
		".changeset/bad.md": "not frontmatter\n",
	});
	const render = (release: PlannedRelease, releaseRecord = sha) =>
		waveRelease(dir, {
			plan: { schemaVersion: 1, releases: [release] },
			date,
			sha,
			releaseRecord,
			runUrl: runLink("10"),
		});
	await expect(render(planned("core", "minor", "1.0.0", "1.1.0", ["../bad"]))).rejects.toThrow(
		/Invalid changeset ID/,
	);
	await expect(render(planned("core", "minor", "1.0.0", "1.1.0", ["bad"]))).rejects.toThrow(
		/Unexpected changeset format/,
	);
	await expect(render(planned("core", "minor", "1.0.0", "1.1.0", ["gone"]))).rejects.toThrow();
	await expect(render(planned("core", "minor", "1.0.0", "1.1.0", ["other"]))).rejects.toThrow(
		/does not list/,
	);
	await expect(render(planned("core", "minor", "1.0.0", "1.1.0", ["none-bump"]))).rejects.toThrow(
		/as none/,
	);
	await expect(
		render(planned("fresh", "none", "1.0.0", "1.0.0", ["initial-bump"], { initial: true })),
	).rejects.toThrow(/Initial changeset .* as patch/);
	await expect(
		waveRelease(dir, {
			plan: {
				schemaVersion: 1,
				releases: [
					planned("core", "patch", "1.0.0", "1.0.1", ["none-bump"]),
					planned("fresh", "none", "1.0.0", "1.0.0", ["none-bump"], { initial: true }),
				],
			},
			date,
			sha,
			releaseRecord: sha,
			runUrl: runLink("10"),
		}),
	).rejects.toThrow(/cannot mix initial and bump/);
	const { changesetIds: _, ...unknown } = planned("core", "minor", "1.0.0", "1.1.0", []);
	await expect(render(unknown)).rejects.toThrow(/Missing changeset IDs/);
	await expect(
		render(planned("core", "patch", "1.0.0", "1.0.1", []), "f".repeat(40)),
	).rejects.toThrow();
});

test("oversized notes are dropped while the table and links stay complete", async () => {
	const note = (length: number) =>
		commit({ ".changeset/big.md": `---\n"@rolebook/core": minor\n---\n\n${"x".repeat(length)}\n` });
	const release = planned("core", "minor", "1.0.0", "1.1.0", ["big"], { directory: "." });
	const render = async (sha: string, releaseRecord = sha) =>
		(
			await waveRelease(dir, {
				plan: { schemaVersion: 1, releases: [release] },
				date,
				sha,
				releaseRecord,
				runUrl: runLink("10"),
			})
		).body;
	const fixed = (await render(note(1))).length - 1;
	const fits = await render(note(maxBody - fixed));
	expect(fits).toHaveLength(maxBody);
	expect(fits).toContain("## Changes");
	const sha = note(maxBody - fixed + 1);
	const record = commit({ "CHANGELOG.md": "Changes" });
	const body = await render(sha, record);
	expect(body.length).toBeLessThan(2000);
	expect(body).not.toContain("## Changes");
	expect(body).not.toContain("xxx");
	expect(body).toContain("| `@rolebook/core` | 1.0.0 | 1.1.0 | minor | [Changelog](");
	expect(body).toContain(`/blob/${record}/CHANGELOG.md`);
	for (const link of [`/commit/${sha})`, `/commit/${record})`, "/actions/runs/10)"])
		expect(body).toContain(link);
});

test("only stable versions can join a wave, including 0.x", () => {
	const check = (version: string) =>
		assertStableVersions([planned("core", "minor", "0.1.0", version, [])]);
	for (const version of ["0.2.0", "1.0.0", "10.20.30"]) check(version);
	for (const version of ["1.0.0-rc.1", "0.2.0-0"])
		expect(() => check(version)).toThrow(/Prerelease/);
	for (const version of ["1.0", "next", "", "v1.0.0", " 1.0.0", "1.0.0+build"])
		expect(() => check(version)).toThrow(/Invalid release version/);
});

async function ready(): Promise<WaveRelease> {
	const release = await mixedWave();
	pushTag(release.tag, release.sha);
	return release;
}
const creates = () => calls.filter((args) => args[0] === "release");
const existing = (release: WaveRelease, delta: Partial<Release> = {}): Release => ({
	tag_name: release.tag,
	name: release.title,
	body: release.body,
	draft: false,
	prerelease: false,
	assets: [],
	...delta,
});

test("publish once as Latest from stdin after both public-content scans", async () => {
	const release = await ready();
	publishWave(dir, release);
	expect(creates()).toEqual([
		`release create ${release.tag} -R ${core} --verify-tag --title`
			.split(" ")
			.concat(release.title, "--notes-file", "-", "--latest"),
	]);
	expect(releases).toEqual([existing(release)]);
	const input = `${release.title}\n${release.body}`;
	expect(scans).toEqual([
		{ mode: "pr", input },
		{ mode: "surface", input },
	]);
});

test("a missing, lightweight or moved remote tag prevents creation and confirmation", async () => {
	const release = await mixedWave();
	expect(() => publishWave(dir, release)).toThrow(/Missing remote tag/);
	const light = await mixedWave();
	pushTag(light.tag, light.sha, false);
	expect(() => publishWave(dir, light)).toThrow(/not an annotated tag/);
	releases = [existing(light)];
	expect(() => publishWave(dir, light)).toThrow(/not an annotated tag/);
	releases = [];
	const moved = await mixedWave();
	pushTag(moved.tag, moved.releaseRecord);
	expect(() => publishWave(dir, moved)).toThrow(/is not at/);
	expect(creates()).toEqual([]);
});

test("a draft, prerelease, release with assets or moved tag is never reused", async () => {
	const release = await ready();
	for (const [delta, error] of [
		[{ draft: true }, /draft release exists/],
		[{ prerelease: true }, /Unexpected prerelease or assets/],
		[{ assets: [{}] }, /Unexpected prerelease or assets/],
	] as const) {
		releases = [existing(release, delta as Partial<Release>)];
		expect(() => publishWave(dir, release)).toThrow(error);
	}
	releases = [existing(release)];
	expect(() => publishWave(dir, { ...release, sha: release.releaseRecord })).toThrow(/is not at/);
	expect(creates()).toEqual([]);
});

test("a published release is accepted as is, with a warning when it was edited", async () => {
	const release = await ready();
	releases = [existing(release, { body: `${release.body.replaceAll("\n", "\r\n")}\r\n` })];
	publishWave(dir, release);
	expect(warn).not.toHaveBeenCalled();
	for (const delta of [{ name: "Edited" }, { body: "Edited" }]) {
		warn.mockClear();
		releases = [existing(release, delta)];
		publishWave(dir, release);
		expect(warn).toHaveBeenCalledTimes(1);
	}
	expect(creates()).toEqual([]);
});

test("Latest follows commit order between waves and replaces any other release", async () => {
	const older = commit({ "a.txt": "old" });
	const release = await ready();
	const newer = commit({ "a.txt": "new" });
	shell("checkout", "-q", "--orphan", "unrelated");
	const unrelated = commit({ "a.txt": "unrelated" });
	const tagged = (sha: string) => {
		pushTag(waveTag("2026-01-11", sha), sha);
		return waveTag("2026-01-11", sha);
	};
	pushTag("npm-2026-01-01", older, false);
	const flag = (name: string) => {
		latest = name;
		releases = [];
		calls = [];
		publishWave(dir, release);
		return creates()[0]?.at(-1);
	};
	const olderTag = tagged(older);
	expect(flag("v1.0.0")).toBe("--latest");
	expect(flag(olderTag)).toBe("--latest");
	expect(flag("npm-2026-01-01")).toBe("--latest");
	expect(flag(tagged(newer))).toBe("--latest=false");
	const other = tagged(unrelated);
	for (const [name, error] of [
		[other, /Cannot order/],
		["npm-missing", /Missing remote tag/],
	] as const)
		expect(() => flag(name)).toThrow(error);
	latest = olderTag;
	releases = [];
	calls = [];
	let mergeBaseError: unknown;
	try {
		publishWave(dir, { ...release, sha: "e".repeat(40) });
	} catch (error) {
		mergeBaseError = error;
	}
	expect((mergeBaseError as { status?: number } | undefined)?.status).toBe(128);
	expect(creates()).toEqual([]);
});

test("an uncertain create is read back once and never repeated", async () => {
	const release = await ready();
	const lists = () => calls.filter((args) => args.includes("--paginate"));
	outcome = "lost";
	publishWave(dir, release);
	expect(creates()).toHaveLength(1);
	expect(lists()).toHaveLength(2);

	outcome = "refused";
	releases = [];
	calls = [];
	expect(() => publishWave(dir, release)).toThrow(`run resume ${release.sha}`);
	expect(creates()).toHaveLength(1);
	expect(lists()).toHaveLength(2);
});
