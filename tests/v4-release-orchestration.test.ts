import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexPages } from "../scripts/release/audit";
import { scan } from "../scripts/release/io";
import {
	approvalSummary,
	checkRegistry,
	checkRun,
	core,
	coverage,
	installPath,
	inventoryPath,
	recordRelease,
	requireSha,
	validatePaths,
} from "../scripts/release/policy";
import { main } from "../scripts/release/promote";
import { digest, provenance, recoverRun, archiveMembers } from "../scripts/release/registry";
import { ready, reviewed } from "../scripts/release/repositories";

const sha = "a".repeat(40);
const run = {
	repository: { full_name: core },
	head_branch: "main",
	head_sha: sha,
	event: "workflow_dispatch",
	path: ".github/workflows/npm-publish.yml",
	conclusion: "success",
	created_at: "2026-01-01",
	display_title: `Publish npm ${sha} (dry run false)`,
};
const name = "@rolebook/core";
const plan = {
	schemaVersion: 1,
	sourceCommit: sha,
	patchSha256: sha,
	releases: [{ name, directory: ".", type: "minor", oldVersion: "1.0.0", newVersion: "1.1.0" }],
};
const artifact = { name, version: "1.1.0", integrity: "sha512-AQ==", sha256: "", tarballPath: "" };

test("refuse unexpected or incomplete run identity, including dry runs", () => {
	checkRun(run, sha);
	for (const delta of [
		{ head_branch: "next" },
		{ head_sha: "b".repeat(40) },
		{ event: "push" },
		{ path: "other" },
		{ repository: { full_name: "other" } },
		{ display_title: run.display_title.replace("false", "true") },
		{ conclusion: "failure" },
		{ conclusion: null },
	])
		expect(() => checkRun({ ...run, ...delta }, sha)).toThrow();
	expect(() => requireSha("main")).toThrow();
	expect(digest(plan)).not.toBe(digest({ ...plan, releases: [] }));
	expect(approvalSummary(plan)).toContain("| @rolebook/core | 1.0.0 | 1.1.0 | minor |");
});
test("no implicit publication or unrecognized options", async () => {
	for (const args of [
		[],
		["deploy"],
		["publish", "main"],
		["docs", sha, "--major"],
		["plan", "--publish"],
		["resume", sha, "other"],
	])
		await expect(main(args)).rejects.toThrow();
});
test("registry and provenance must match the source, bytes and run", () => {
	const record = {
		name,
		version: "1.1.0",
		dist: { integrity: "sha512-AQ==", attestations: { url: "registry" } },
	};
	checkRegistry(artifact, record);
	for (const delta of [
		{ name: "other" },
		{ version: "1.0.0" },
		{ dist: {} },
		{ dist: { integrity: "sha512-AQ==" } },
	])
		expect(() => checkRegistry(artifact, { ...record, ...delta })).toThrow();
	const proof = {
		subject: [{ digest: { sha512: "01" } }],
		predicate: {
			buildDefinition: {
				resolvedDependencies: [
					{
						uri: `git+https://github.com/${core}@refs/heads/main`,
						digest: { gitCommit: sha },
					},
				],
			},
			runDetails: {
				metadata: { invocationId: `https://github.com/${core}/actions/runs/10/attempts/1` },
			},
		},
	};
	expect(provenance(proof, artifact, sha, "10")).toBe(true);
	expect(provenance(proof, artifact, sha, "1")).toBe(false);
	expect(provenance(proof, artifact, "other", "10")).toBe(false);
	expect(provenance(proof, { ...artifact, integrity: "sha512-Ag==" }, sha, "10")).toBe(false);
});
test("review gate rejects stale approvals, blocked checks, drafts and unresolved discussions", () => {
	const pr = {
		state: "OPEN",
		mergeStateStatus: "CLEAN",
		reviewDecision: "APPROVED",
		isDraft: false,
	};
	expect(ready(pr)).toBe(true);
	for (const delta of [
		{ state: "CLOSED" },
		{ isDraft: true },
		{ reviewDecision: "REVIEW_REQUIRED" },
		{ mergeStateStatus: "BLOCKED" },
		{ mergeStateStatus: "BEHIND" },
	])
		expect(ready({ ...pr, ...delta })).toBe(false);
	const pageInfo = { hasNextPage: false };
	const vote = { author: { login: "maintainer" }, commit: { oid: sha }, state: "APPROVED" };
	const data = {
		author: { login: "author" },
		reviewThreads: { nodes: [], pageInfo },
		latestReviews: { nodes: [vote], pageInfo },
	};
	expect(reviewed(data, sha, true)).toBe(true);
	expect(reviewed(data, "old", true)).toBe(false);
	expect(reviewed({ ...data, author: vote.author }, sha, true)).toBe(false);
	expect(
		reviewed({ ...data, reviewThreads: { nodes: [{ isResolved: false }], pageInfo } }, sha, true),
	).toBe(false);
	expect(reviewed({ ...data, latestReviews: { nodes: [], pageInfo } }, sha, true)).toBe(false);
});
test("require runtime documentation and skills decisions even when one surface is unchanged", () => {
	const path = "packages/sharing/src/index.ts";
	expect(() => coverage([path], "")).toThrow(/Docs/);
	expect(() => coverage([path, "docs/site/a.mdx"], "")).toThrow(/Skills/);
	coverage([path, "docs/site/a.mdx", "skills/src/guide.md"], "");
	coverage(
		["src/index.ts"],
		"Docs unchanged: preserves the documented results\nSkills unchanged: no usage changes",
	);
	coverage(["tests/foo.ts", "packages/cli/src/a.test.ts"], "");
});
test("installation and inventory follow verified versions, failing on stale or unexpected paths", () => {
	const dir = mkdtempSync(join(tmpdir(), "record-"));
	try {
		mkdirSync(join(dir, ".github/ci"), { recursive: true });
		mkdirSync(join(dir, "docs/site"), { recursive: true });
		writeFileSync(
			join(dir, inventoryPath),
			JSON.stringify({ packages: [{ name, directory: ".", latestPublished: "1.0.0" }] }),
		);
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version: "1.1.0" }));
		writeFileSync(join(dir, installPath), "| `@rolebook/core` | 1.0.0 | subpaths |\n");
		recordRelease(dir, plan, "2026-02-01");
		expect(readFileSync(join(dir, installPath), "utf8")).toContain("1.1.0 | subpaths");
		expect(
			JSON.parse(readFileSync(join(dir, inventoryPath), "utf8")).packages[0].latestPublished,
		).toBe("1.1.0");
		expect(() => recordRelease(dir, plan, "2026-02-01")).toThrow(/Stale/);
		validatePaths(["package.json", "bun.lock", ".changeset/foo.md"], ["."]);
		expect(() => validatePaths(["src/index.ts"], ["."])).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
test("live audit rejects stale aliases, missing and duplicate entries", () => {
	const index = "- [Install](/docs/installation)\n  - [Skills](/docs/agents/skills)";
	expect(indexPages(index, index)).toHaveLength(2);
	expect(() => indexPages(index, "old")).toThrow();
	expect(() => indexPages("home", "home")).toThrow();
	expect(() => indexPages(`${index}\n${index}`, `${index}\n${index}`)).toThrow();
});
test("a missing external publication checker blocks publication", () => {
	const prev = process.env.ROLEBOOK_PUBLIC_CHECK;
	try {
		process.env.ROLEBOOK_PUBLIC_CHECK = join(tmpdir(), `missing-${crypto.randomUUID()}`);
		expect(() => scan(process.cwd(), "ref")).toThrow();
	} finally {
		if (prev === undefined) delete process.env.ROLEBOOK_PUBLIC_CHECK;
		else process.env.ROLEBOOK_PUBLIC_CHECK = prev;
	}
});

test("replay uses the existing merged tree and never pushes, merges or approves twice", () => {
	const dir = mkdtempSync(join(tmpdir(), "release-host-"));
	const tip = "b".repeat(40);
	const merged = "c".repeat(40);
	const url = `https://github.com/${core}/pull/1`;
	const pr = {
		url,
		headRefOid: tip,
		baseRefOid: sha,
		headRefName: "release/test",
		baseRefName: "main",
		headRepositoryOwner: { login: "rolebook-authz" },
		state: "OPEN",
		mergeStateStatus: "CLEAN",
		reviewDecision: "",
		title: "Record",
		body: "Guide",
		isDraft: false,
	};
	const fixture = (name: string, text: string) =>
		writeFileSync(join(dir, name), `#!/bin/sh\nset -eu\necho "${name} $*" >> "$LOG"\n${text}`, {
			mode: 0o700,
		});
	try {
		fixture("checker", "exit 0");
		fixture(
			"git",
			`
case "$1" in
 write-tree) echo tree ;;
 rev-parse) if [ "$2" = HEAD ]; then echo ${tip}; else echo tree; fi ;;
 remote) echo https://github.com/${core}.git ;;
 show) echo ${sha} ;;
 ls-remote|cat-file|diff|fetch|commit|push|merge-base) ;;
 *) exit 20 ;;
esac`,
		);
		const pageInfo = { hasNextPage: false };
		const discussion = {
			author: { login: "author" },
			reviewThreads: { nodes: [], pageInfo },
			latestReviews: { nodes: [], pageInfo },
		};
		const done = { ...pr, state: "MERGED", mergeCommit: { oid: merged } };
		fixture(
			"gh",
			`
case "$1 $2" in
 "pr list") if [ -f "$DONE" ]; then echo '${JSON.stringify([done])}'; else echo '[]'; fi ;;
 "pr view") if [ -f "$DONE" ]; then echo '${JSON.stringify(done)}'; else echo '${JSON.stringify(pr)}'; fi ;;
 "pr create") echo ${url} ;;
 "pr checks") echo '[{"name":"CI Gate","bucket":"pass"},{"name":"Affected checks","bucket":"pass"}]' ;;
 "pr merge") echo merged > "$DONE" ;;
 "api graphql") echo '${JSON.stringify({ data: { repository: { pullRequest: discussion } } })}' ;;
 "api repos/${core}/commits/main") if [ -f "$DONE" ]; then echo '{"sha":"${"d".repeat(40)}"}'; else echo '{"sha":"${sha}"}'; fi ;;
 *) exit 21 ;;
esac`,
		);
		const file = join(import.meta.dir, "../scripts/release/repositories.ts");
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`import {propose} from ${JSON.stringify(file)};for(const i of [1,2]) await propose(process.cwd(),"${core}","${sha}","release/test","Record","Guide");`,
			],
			{
				cwd: dir,
				env: {
					PATH: dir,
					LOG: join(dir, "log"),
					DONE: join(dir, "done"),
					ROLEBOOK_PUBLIC_CHECK: join(dir, "checker"),
				},
				timeout: 5000,
			},
		);
		expect(result.stderr.toString()).toBe("");
		expect(result.exitCode).toBe(0);
		const calls = readFileSync(join(dir, "log"), "utf8");
		for (const mutation of ["git push", "gh pr create", "gh pr merge"])
			expect(calls.split(mutation)).toHaveLength(2);
		expect(calls).toContain(`--match-head-commit ${tip}`);
		expect(calls).toContain(`git merge-base --is-ancestor ${merged}`);
		expect(calls.indexOf("checker surface")).toBeLessThan(calls.indexOf("git push"));
		expect(calls).not.toMatch(/--admin|--auto|--force|--no-verify|pending_deployments/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("recover exactly one live dispatch and never guess from an unrelated or ambiguous run", () => {
	const candidate = { ...run, id: 10, conclusion: null };
	const dry = { ...candidate, display_title: run.display_title.replace("false", "true") };
	expect(recoverRun([dry, candidate], sha)).toBe("10");
	expect(() => recoverRun([dry, { ...candidate, head_sha: "b".repeat(40) }], sha)).toThrow(
		/No matching/,
	);
	expect(() => recoverRun([candidate, { ...candidate, id: 11 }], sha)).toThrow(/Ambiguous/);
	checkRun(candidate, sha, true);
	expect(() => checkRun(candidate, sha)).toThrow();
});

test("reject ambiguous release archives and never prompt for approval after a digest failure", () => {
	const entries = ["release-plan.json", "release.patch", "tarballs/example.tgz"];
	archiveMembers(entries);
	for (const unexpected of ["release.patch", "../escape", "tarballs/../other.tgz"])
		expect(() => archiveMembers([...entries, unexpected])).toThrow();
	const dir = mkdtempSync(join(tmpdir(), "release-approval-"));
	try {
		writeFileSync(
			join(dir, "gh"),
			`#!/bin/sh\necho '${JSON.stringify({ ...run, conclusion: null })}'\n`,
			{ mode: 0o700 },
		);
		writeFileSync(join(dir, "release.zip"), "different bytes");
		writeFileSync(join(dir, "digest"), "sha256:incorrect");
		const file = join(import.meta.dir, "../scripts/release/registry.ts");
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`import {approvedRun} from ${JSON.stringify(file)};await approvedRun(".", ".", "10","${sha}","unused")`,
			],
			{ cwd: dir, env: { PATH: dir }, timeout: 5000 },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain("Cached release digest mismatch");
		expect(result.stdout.toString()).not.toContain("https://github.com");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an older skills tag is reusable only for identical content, without moving the tag", () => {
	const dir = mkdtempSync(join(tmpdir(), "release-tag-"));
	try {
		writeFileSync(
			join(dir, "git"),
			`#!/bin/sh
case "$1" in
remote) echo https://github.com/${core}-skills.git ;;
ls-remote) echo "${"b".repeat(40)} refs/tags/v1.0.0" ;;
fetch) ;;
rev-parse) if [ "$2" = "FETCH_HEAD^{tree}" ]; then echo "$TAG_TREE"; else echo tree; fi ;;
*) exit 12 ;;
esac`,
			{ mode: 0o700 },
		);
		const file = join(import.meta.dir, "../scripts/release/repositories.ts");
		const code = `import {tag} from ${JSON.stringify(file)};tag(".","${core}-skills","v1.0.0","${sha}","${sha}",true)`;
		const check = (tree: string) =>
			Bun.spawnSync([process.execPath, "-e", code], {
				cwd: dir,
				env: { PATH: dir, TAG_TREE: tree },
				timeout: 5000,
			});
		expect(check("tree").exitCode).toBe(0);
		expect(check("different").stderr.toString()).toContain("Conflicting tag");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
