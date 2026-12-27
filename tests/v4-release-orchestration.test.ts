import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexPages } from "../scripts/release/audit";
import {
	apiGet,
	cleanEnv,
	ghGraphqlRead,
	isAmbiguousMergeError,
	isAmbiguousQueueError,
	isFetchRateLimit,
	isGhNotFound,
	isGhRateLimit,
	isTransientCommandError,
	scan,
	system,
} from "../scripts/release/io";
import {
	approvalSummary,
	awaitingTitle,
	checkRegistry,
	checkRun,
	core,
	coverage,
	installPath,
	mcpManifestPath,
	inventoryPath,
	recordRelease,
	requireSha,
	validatePaths,
} from "../scripts/release/policy";
import { main } from "../scripts/release/promote";
import {
	approvedRun,
	archiveMembers,
	digest,
	identifyRun,
	provenance,
	recoverRun,
} from "../scripts/release/registry";
import { ready, reviewed } from "../scripts/release/repositories";

const sha = "a".repeat(40);
const run = {
	id: 10,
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
const artifact = {
	name,
	version: "1.1.0",
	integrity: "sha512-AQ==",
	sha256: "",
	tarballPath: "",
	requires: {},
};

test("refuse unexpected or incomplete run identity, including dry runs", () => {
	checkRun(run, sha, "10");
	for (const delta of [
		{ id: 11 },
		{ id: "10" as unknown as number },
		{ id: 10.5 },
		{ id: Number.NaN },
		{ head_branch: "next" },
		{ head_sha: "b".repeat(40) },
		{ event: "push" },
		{ path: "other" },
		{ repository: { full_name: "other" } },
		{ display_title: run.display_title.replace("false", "true") },
		{ conclusion: "failure" },
		{ conclusion: null },
	])
		expect(() => checkRun({ ...run, ...delta }, sha, "10")).toThrow();
	expect(() => checkRun(run, sha, "010")).toThrow();
	expect(() => checkRun(run, sha, "10 ")).toThrow();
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
test("a CLI release also moves the MCP listing and the install commands to the new major", () => {
	const dir = mkdtempSync(join(tmpdir(), "record-cli-"));
	const cli = "@rolebook/cli";
	try {
		for (const path of [".github/ci", "docs/site", "packages/cli"])
			mkdirSync(join(dir, path), { recursive: true });
		const put = (path: string, value: unknown) =>
			writeFileSync(join(dir, path), JSON.stringify(value));
		put(inventoryPath, {
			packages: [{ name: cli, directory: "packages/cli", latestPublished: "1.3.1" }],
		});
		put("packages/cli/package.json", { name: cli, version: "2.0.0" });
		writeFileSync(
			join(dir, installPath),
			"npm install @rolebook/cli@1 @rolebook/cli-extra@1 @rolebook/core@1\n`@rolebook/cli@1.2`\n| `@rolebook/cli` | 1.3.1 | `rolebook` |\n",
		);
		const release = {
			name: cli,
			directory: "packages/cli",
			type: "major",
			oldVersion: "1.3.1",
			newVersion: "2.0.0",
		};
		const record = () => recordRelease(dir, { ...plan, releases: [release] }, "2026-02-01");
		put(mcpManifestPath, { version: "1.3.1", packages: [] });
		expect(record).toThrow(/one @rolebook\/cli package in the MCP listing/);
		put(mcpManifestPath, {
			title: "Rolebook",
			version: "1.3.1",
			packages: [{ identifier: cli, version: "1.3.1" }],
		});
		record();
		expect(JSON.parse(readFileSync(join(dir, mcpManifestPath), "utf8"))).toEqual({
			title: "Rolebook",
			version: "2.0.0",
			packages: [{ identifier: cli, version: "2.0.0" }],
		});
		expect(readFileSync(join(dir, installPath), "utf8")).toBe(
			"npm install @rolebook/cli@2 @rolebook/cli-extra@1 @rolebook/core@1\n`@rolebook/cli@1.2`\n| `@rolebook/cli` | 2.0.0 | `rolebook` |\n",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
test("the first AI release fills in each unpublished row of the installation guide", () => {
	const dir = mkdtempSync(join(tmpdir(), "record-ai-"));
	const names = ["ai", "mcp", "tanstack-ai", "vercel-ai-sdk"].map((short) => `@rolebook/${short}`);
	try {
		mkdirSync(join(dir, "docs/site"), { recursive: true });
		mkdirSync(join(dir, ".github/ci"), { recursive: true });
		// The real files, put back to the state before the first release.
		const inventory = JSON.parse(readFileSync(inventoryPath, "utf8"));
		const rows = inventory.packages.filter((row: { name: string }) => names.includes(row.name));
		let before = readFileSync(installPath, "utf8");
		for (const row of rows) {
			row.latestPublished = null;
			before = before.replace(
				new RegExp(`^(\\| \`${row.name}\` \\| )[^|]+ \\|`, "m"),
				"$1unpublished |",
			);
			mkdirSync(join(dir, row.directory), { recursive: true });
			writeFileSync(
				join(dir, row.directory, "package.json"),
				JSON.stringify({ name: row.name, version: "1.0.0" }),
			);
		}
		writeFileSync(join(dir, inventoryPath), JSON.stringify(inventory));
		const releases = rows.map((row: { name: string; directory: string }) => ({
			name: row.name,
			directory: row.directory,
			type: "none",
			oldVersion: "1.0.0",
			newVersion: "1.0.0",
			initial: true,
		}));
		expect(releases).toHaveLength(names.length);
		const record = () => recordRelease(dir, { ...plan, releases }, "2026-02-01");

		const [engine] = names;
		const row = before.split("\n").find((line) => line.startsWith(`| \`${engine}\` |`));
		writeFileSync(join(dir, installPath), before.replace(`${row}`, `${row}\n${row}`));
		expect(record).toThrow(/Expected one reviewed installation row for @rolebook\/ai /);

		writeFileSync(join(dir, installPath), before);
		record();
		const expected = names.reduce(
			(text, name) => text.replace(`| \`${name}\` | unpublished |`, `| \`${name}\` | 1.0.0 |`),
			before,
		);
		expect(readFileSync(join(dir, installPath), "utf8")).toBe(expected);
		expect(
			expected.match(/^\| `@rolebook\/(ai|mcp|tanstack-ai|vercel-ai-sdk)` \| 1\.0\.0 \|/gm),
		).toHaveLength(4);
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
 "api graphql") case "$*" in
   *"mergeQueue("*) echo '${JSON.stringify({
			data: {
				repository: {
					nameWithOwner: core,
					mergeQueue: null,
					pullRequest: {
						...pr,
						id: "PR_1",
						mergeCommit: null,
						isMergeQueueEnabled: false,
						isInMergeQueue: false,
						autoMergeRequest: null,
						mergeQueueEntry: null,
						timelineItems: { nodes: [] },
					},
				},
			},
		})}' ;;
   *) echo '${JSON.stringify({ data: { repository: { pullRequest: discussion } } })}' ;;
  esac ;;
 "api --paginate") echo '[[{"type":"deletion"}]]' ;;
 "api repos/${core}/commits/main") if [ -f "$DONE" ]; then echo '{"sha":"${"d".repeat(40)}"}'; else echo '{"sha":"${sha}"}'; fi ;;
 *) exit 21 ;;
esac`,
		);
		const file = join(import.meta.dir, "../scripts/release/repositories.ts");
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`import {propose} from ${JSON.stringify(file)};for(const i of [1,2]) await propose(process.cwd(),{repo:"${core}",mode:"direct",checks:["Affected checks","CI Gate"],hold:false},"${sha}","release/test","Record","Guide");`,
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
	checkRun(candidate, sha, "10", true);
	expect(() => checkRun(candidate, sha, "10")).toThrow();
});

test("only a pending run whose title is not rendered yet may be waited for", () => {
	const pending = { ...run, conclusion: null, display_title: "Publish npm packages" };
	for (const display_title of [
		pending.display_title,
		"",
		`Publish npm \${{ inputs.expected_sha }} (dry run \${{ inputs.dry_run }})`,
	]) {
		expect(awaitingTitle({ ...pending, display_title }, sha, "10")).toBe(true);
		expect(() => checkRun({ ...pending, display_title }, sha, "10", true)).toThrow();
	}
	// Rendered titles and finished runs are left to checkRun, which accepts only the live title.
	for (const [delta, valid] of [
		[{ display_title: run.display_title }, true],
		[{ display_title: run.display_title.replace("false", "true") }, false],
		[{ display_title: run.display_title.replace(sha, "b".repeat(40)) }, false],
		[{ conclusion: "success" }, false],
		[{ conclusion: "failure" }, false],
	] as const) {
		const other = { ...pending, ...delta };
		expect(awaitingTitle(other, sha, "10")).toBe(false);
		if (valid) checkRun(other, sha, "10", true);
		else expect(() => checkRun(other, sha, "10", true)).toThrow();
	}
	for (const delta of [
		{ id: 11 },
		{ head_branch: "next" },
		{ head_sha: "b".repeat(40) },
		{ event: "push" },
		{ path: "other" },
		{ repository: { full_name: "other" } },
	])
		expect(() => awaitingTitle({ ...pending, ...delta }, sha, "10")).toThrow(/Expected a success/);
	// A lookup without a run ID never guesses from an unrendered title.
	expect(() => recoverRun([pending], sha)).toThrow(/wait briefly and retry resume/);
});

describe("the 60 second wait for a run title", () => {
	const second = 1000;
	const original = { ...system };
	const titled = { ...run, conclusion: null };
	const untitled = { ...titled, display_title: "Publish npm packages" };
	const resumeHint = `Workflow run 10 did not show its title within 60s. Wait briefly and run resume ${sha} 10.`;
	const failure = (extra: object) => Object.assign(new Error("gh failed"), extra);
	const timeout = () => failure({ code: "ETIMEDOUT", status: null, stderr: "" });
	const badGateway = () => failure({ status: 1, stderr: "gh: Bad Gateway (HTTP 502)" });

	let now = 0;
	/** When each read of the run started, in seconds, and the timeout it was given. */
	let reads: { at: number; timeout: number }[] = [];
	/** Answers a read of the run; it may move the clock to make the read take time. */
	let answer: (at: number) => object;
	/** The length of every wait between two reads. */
	let delays: number[] = [];
	let log: ReturnType<typeof spyOn>;
	beforeEach(() => {
		now = 0;
		reads = [];
		delays = [];
		log = spyOn(console, "log").mockImplementation(() => undefined);
		system.now = () => now;
		system.pause = (ms) => {
			now += ms as number;
		};
		system.delay = (async (ms: number) => {
			delays.push(ms);
			now += ms;
		}) as typeof system.delay;
		system.execFileSync = ((_tool: string, args: string[], options: { timeout: number }) => {
			if (args[1]?.endsWith("/artifacts")) return JSON.stringify({ artifacts: [] });
			const at = now / second;
			reads.push({ at, timeout: options.timeout });
			return JSON.stringify(answer(at));
		}) as typeof system.execFileSync;
	});
	afterEach(() => {
		Object.assign(system, original);
		log.mockRestore();
	});

	/** Makes the read at three seconds slow, so that the reads after it start `seconds` later. */
	const shifted =
		(seconds: number, next: (at: number) => object = () => untitled) =>
		(at: number) => {
			if (at === 3) now += seconds * second;
			return at <= 3 ? untitled : next(at);
		};
	const approve = (options?: { allowInitialNotFound: boolean }) =>
		approvedRun("unused-state", "unused-tmp", "10", sha, "unused", options);

	for (const [name, wait] of [
		["identifyRun", () => identifyRun("10", sha)],
		["approvedRun", () => approve()],
	] as const) {
		test(`${name} does not read again after sleeping to the deadline`, async () => {
			answer = shifted(2);
			await expect(wait()).rejects.toThrow(resumeHint);
			expect(now).toBe(60 * second);
			// The last read may only take what is left of the wait.
			expect(reads.at(-1)).toEqual({ at: 59, timeout: second });
		});

		for (const [kind, error] of [
			["timeout", timeout],
			["server error", badGateway],
		] as const)
			test(`${name} reports the title wait when a ${kind} outlasts it`, async () => {
				const cause = error();
				answer = shifted(1, (at) => {
					if (at < 58) return untitled;
					now = 61 * second;
					throw cause;
				});
				const rejection = await wait().then(
					() => undefined,
					(thrown: Error) => thrown,
				);
				expect(rejection?.message).toBe(resumeHint);
				let origin: unknown = rejection?.cause;
				while (origin instanceof Error && origin.cause !== undefined) origin = origin.cause;
				expect(origin).toBe(cause);
				expect(reads.at(-1)).toEqual({ at: 58, timeout: 2 * second });
			});

		test(`${name} does not hide a permanent failure at the deadline`, async () => {
			answer = shifted(1, (at) => {
				if (at < 58) return untitled;
				now = 61 * second;
				throw failure({ status: 1, stderr: "gh: Bad credentials (HTTP 401)" });
			});
			await expect(wait()).rejects.toThrow(/Bad credentials/);
		});

		test(`${name} reports a server error that ends the reads before the deadline`, async () => {
			const cause = badGateway();
			answer = shifted(1, (at) => {
				if (at < 58) return untitled;
				throw cause;
			});
			const rejection = await wait().then(
				() => undefined,
				(thrown: Error) => thrown,
			);
			expect(rejection?.message).toContain("Bad Gateway (HTTP 502)");
			expect(rejection?.message).not.toContain("did not show its title");
			expect(rejection?.cause).toBe(cause);
			// The retry at 59 seconds failed too, and the next one would start at the deadline.
			expect(reads.at(-1)).toEqual({ at: 59, timeout: second });
			expect(now).toBe(59 * second);
		});

		test(`${name} refuses a title that arrives after the deadline`, async () => {
			answer = shifted(1, (at) => {
				if (at < 58) return untitled;
				now = Math.max(now, 60 * second);
				return titled;
			});
			await expect(wait()).rejects.toThrow(resumeHint);
			expect(reads.at(-1)?.at).toBe(58);
		});
	}

	test("identifyRun accepts a title that arrives just in time", async () => {
		answer = shifted(1, (at) => {
			if (at < 58) return untitled;
			now = 60 * second - 1;
			return titled;
		});
		await identifyRun("10", sha);
		expect(now).toBe(60 * second - 1);
	});

	test("a run first seen after 55 seconds gets its own 60 seconds, not restarted by placeholders", async () => {
		const visible = (next: (at: number) => object) => (at: number) => {
			if (at < 55) throw failure({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
			return next(at);
		};
		answer = visible(() => untitled);
		await expect(approve({ allowInitialNotFound: true })).rejects.toThrow(resumeHint);
		expect(now).toBe(115 * second);
		expect(reads.at(-1)?.at).toBe(112);

		now = 0;
		answer = visible((at) => (at < 112 ? untitled : at < 120 ? titled : run));
		// Past the title wait: the finished run is refused only for its missing archive.
		await expect(approve({ allowInitialNotFound: true })).rejects.toThrow(
			/Missing release archive/,
		);
		expect(now).toBe(127 * second);
	});

	test("a run with a verified title is polled for the full 90 minutes", async () => {
		answer = (at) => (at < 6 ? untitled : titled);
		await expect(approve()).rejects.toThrow(/Approval or publication still pending/);
		expect(now).toBeGreaterThanOrEqual(90 * 60 * second);
		// Reads after the verification are no longer limited by the title wait.
		expect(reads.find(({ at }) => at === 51)?.timeout).toBe(25 * second);
		expect(reads.filter(({ at }) => at > 60).length).toBeGreaterThan(300);
	});

	for (const [when, lost] of [
		["within", 21],
		["after", 66],
	] as const)
		test(`a verified title that turns into a placeholder ${when} the title wait is refused at once`, async () => {
			let placeholders = 0;
			answer = (at) => {
				if (at >= 6 && at < lost) return titled;
				// Ends the test instead of spinning if the run is read again.
				if (at >= lost && ++placeholders > 1) throw new Error("The run was read again");
				return untitled;
			};
			await expect(approve()).rejects.toThrow(/Expected a successful live npm workflow/);
			expect(placeholders).toBe(1);
			expect(reads.at(-1)?.at).toBe(lost);
			expect(now).toBe(lost * second);
			expect(delays).not.toContain(0);
		});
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

test("classify transient vs permanent gh and git command failures strictly", () => {
	const err = (extra: Record<string, unknown>) => Object.assign(new Error("cmd failed"), extra);
	// gh transient cases
	expect(isTransientCommandError("gh", err({ code: "ETIMEDOUT", status: null, stderr: "" }))).toBe(
		true,
	);
	expect(
		isTransientCommandError(
			"gh",
			err({ status: 1, stderr: "error connecting to api.github.com\n" }),
		),
	).toBe(true);
	expect(
		isTransientCommandError(
			"gh",
			err({ status: 1, stderr: Buffer.from("dial tcp 140.82.121.5:443: i/o timeout") }),
		),
	).toBe(true);
	expect(isTransientCommandError("gh", err({ status: 1, stderr: "gh: HTTP 502\n" }))).toBe(true);
	expect(
		isTransientCommandError("gh", err({ status: 1, stderr: "gh: Bad Gateway (HTTP 502)\n" })),
	).toBe(true);
	expect(isTransientCommandError("gh", err({ status: 1, stderr: "tls handshake timeout" }))).toBe(
		true,
	);
	expect(
		isTransientCommandError(
			"gh",
			err({ status: 1, stderr: 'non-200 OK status code: 502 Bad Gateway body: ""' }),
		),
	).toBe(true);
	expect(
		isTransientCommandError(
			"gh",
			err({ status: 1, stderr: 'Post "https://api.github.com/graphql": EOF\n' }),
		),
	).toBe(true);
	expect(
		isTransientCommandError(
			"gh",
			err({ status: 1, stderr: 'Get "https://api.github.com/repos/a/b": EOF\n' }),
		),
	).toBe(true);
	expect(
		isTransientCommandError(
			"gh",
			err({
				status: 1,
				stderr: "HTTP/2 stream 1 was not closed cleanly: INTERNAL_ERROR (err 2)",
			}),
		),
	).toBe(true);
	expect(
		isTransientCommandError(
			"gh",
			err({ status: 1, stderr: "Client.Timeout exceeded while awaiting headers" }),
		),
	).toBe(true);
	// gh non-transient cases (negative-first exclusions, wrong exit codes, spawn errors, URLs)
	for (const sample of [
		{ code: "ENOENT", status: null, stderr: "error connecting to api.github.com" },
		{ status: 2, stderr: "error connecting to api.github.com" },
		{ status: 4, stderr: "error connecting to api.github.com" },
		{ status: 8, stderr: "error connecting to api.github.com" },
		{ status: 128, stderr: "dial tcp 140.82.121.5:443: i/o timeout" },
		{ status: 1, stderr: "" },
		{ status: 1, stderr: "gh: Not Found (HTTP 404)" },
		{ status: 1, stderr: "gh: HTTP 403 rate limit exceeded" },
		{ status: 1, stderr: "gh: HTTP 429 API rate limit exceeded" },
		{ status: 1, stderr: "gh: HTTP 422 timeout field invalid" },
		{ status: 1, stderr: 'non-200 OK status code: 403 Forbidden body: "EOF"' },
		{ status: 1, stderr: "GraphQL: timeout talking to backend" },
		{ status: 1, stderr: "gh: GraphQL: timeout talking to backend" },
		{ status: 1, stderr: "GraphQL: Something went wrong while executing your query" },
		{ status: 1, stderr: "gh: bad input: eof token" },
		{ status: 1, stderr: "http2: GOAWAY ENHANCE_YOUR_CALM" },
		{ status: 1, stderr: "x509: certificate signed by unknown authority" },
		{ status: 1, stderr: "tls: failed to verify certificate" },
		{ status: 1, stderr: "gh: Bad Request https://api.github.com/actions/runs/5021234" },
		{ status: 1, stderr: "unknown failure" },
	])
		expect(isTransientCommandError("gh", err(sample))).toBe(false);
	// git exit 128: transient vs permanent
	for (const stderr of [
		"fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com",
		"fatal: unable to access 'https://github.com/a/b.git/': Failed to connect to github.com port 443: Connection timed out",
		"fatal: unable to access 'https://github.com/a/b.git/': Empty reply from server",
		"fatal: unable to access 'https://github.com/a/b.git/': LibreSSL SSL_ERROR_SYSCALL in connection to github.com:443",
		"error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502",
		"error: RPC failed; curl 56 Recv failure: Connection reset by peer",
		"fatal: unable to access 'https://github.com/a/b.git/': Operation too slow. Less than 1 bytes/sec transferred the last 60 seconds",
	])
		expect(isTransientCommandError("git", err({ status: 128, stderr }))).toBe(true);
	for (const stderr of [
		"fatal: repository 'https://github.com/a/b.git/' not found",
		"fatal: bad revision 'deadbeef'",
		"fatal: Authentication failed for 'https://github.com/a/b.git/'",
		"fatal: unable to access 'https://github.com/a/b.git/': SSL certificate problem: self-signed certificate",
		"error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403",
		"error: RPC failed; curl 35",
		"error: RPC failed; curl 23 Failed writing body\nfatal: the remote end hung up unexpectedly",
		"error: RPC failed; curl 23 Failed writing body\nfatal: early EOF",
	])
		expect(isTransientCommandError("git", err({ status: 128, stderr }))).toBe(false);
	// Merge-only ambiguous classifier
	expect(
		isAmbiguousMergeError(err({ status: 1, stderr: "error connecting to api.github.com\n" })),
	).toBe(true);
	expect(
		isAmbiguousMergeError(
			err({
				status: 1,
				stderr: "GraphQL: Something went wrong while executing your query on MergePullRequest",
			}),
		),
	).toBe(true);
	expect(
		isAmbiguousMergeError(
			err({
				status: 1,
				stderr: "gh: GraphQL: Something went wrong while executing your query",
			}),
		),
	).toBe(true);
	// `gh api graphql`, which sends the merge queue mutations, has no "GraphQL:" prefix.
	expect(
		isAmbiguousMergeError(
			err({
				status: 1,
				stderr: "gh: Something went wrong while executing your query. Please include `ABC:1`.\n",
			}),
		),
	).toBe(true);
	for (const sample of [
		null,
		{
			code: "ENOENT",
			status: null,
			stderr: "GraphQL: Something went wrong while executing your query",
		},
		{ status: 4, stderr: "GraphQL: Something went wrong while executing your query" },
		{ status: 1, stderr: "" },
		{ status: 1, stderr: "gh: GraphQL: Pull request is not mergeable" },
		{
			status: 1,
			stderr: "gh: GraphQL: Something went wrong while executing your query (HTTP 403)",
		},
		{
			status: 1,
			stderr: "gh: GraphQL: Something went wrong while executing your query rate limit",
		},
		{ status: 1, stderr: "gh: Pull request is not mergeable" },
		{ status: 1, stderr: "Something went wrong while executing your query" },
		{ status: 1, stderr: "gh: Something went wrong while executing your query (HTTP 403)" },
	])
		for (const ambiguous of [isAmbiguousMergeError, isAmbiguousQueueError])
			expect(ambiguous(sample === null ? null : err(sample))).toBe(false);
	// `gh api graphql` fails on a response it cannot parse. Only the queue mutations use it.
	for (const stderr of [
		"unexpected end of JSON input\n",
		"invalid character '<' looking for beginning of value\n",
	]) {
		expect(isAmbiguousQueueError(err({ status: 1, stderr }))).toBe(true);
		expect(isAmbiguousQueueError(err({ status: 1, stderr: Buffer.from(stderr) }))).toBe(true);
		expect(isAmbiguousMergeError(err({ status: 1, stderr }))).toBe(false);
		expect(isAmbiguousQueueError(err({ status: 4, stderr }))).toBe(false);
		expect(isAmbiguousQueueError(err({ status: 1, stderr: `${stderr}gh: HTTP 403` }))).toBe(false);
	}
	expect(
		isAmbiguousQueueError(err({ status: 1, stderr: "error connecting to api.github.com\n" })),
	).toBe(true);
	// Helpers
	expect(isFetchRateLimit(Object.assign(new Error("429"), { status: 429 }))).toBe(true);
	expect(isFetchRateLimit(Object.assign(new Error("503"), { status: 503 }))).toBe(false);
	expect(isFetchRateLimit(null)).toBe(false);
	expect(isGhNotFound(err({ status: 1, stderr: "gh: Not Found (HTTP 404)" }))).toBe(true);
	expect(isGhNotFound(err({ status: 1, stderr: "gh: HTTP 502" }))).toBe(false);
	expect(isGhNotFound(err({ status: 4, stderr: "gh: Not Found (HTTP 404)" }))).toBe(false);
	expect(isGhRateLimit(err({ status: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" }))).toBe(
		true,
	);
	expect(isGhRateLimit(err({ status: 1, stderr: "gh: Not Found (HTTP 404)" }))).toBe(false);
	const env = cleanEnv({
		GH_DEBUG: "api",
		DEBUG: "1",
		CLICOLOR_FORCE: "1",
		LC_ALL: "fr_FR.UTF-8",
		KEEP: "yes",
	});
	expect(env.GH_DEBUG).toBeUndefined();
	expect(env.DEBUG).toBeUndefined();
	expect(env.CLICOLOR_FORCE).toBeUndefined();
	expect(env.LC_ALL).toBeUndefined();
	expect(env.LC_MESSAGES).toBe("C");
	expect(env.LANGUAGE).toBe("C");
	expect(env.GIT_HTTP_LOW_SPEED_LIMIT).toBe("1");
	expect(env.GIT_HTTP_LOW_SPEED_TIME).toBe("60");
	expect(env.KEEP).toBe("yes");
	expect(env.GH_PROMPT_DISABLED).toBe("1");
	expect(env.GIT_TERMINAL_PROMPT).toBe("0");
	expect(env.GH_NO_UPDATE_NOTIFIER).toBe("1");
	expect(env.GH_SPINNER_DISABLED).toBe("1");
	expect(env.NO_COLOR).toBe("1");
	expect(env.CLICOLOR).toBe("0");
	expect(() => apiGet("-bad")).toThrow(/Invalid GitHub API path/);
	expect(() => apiGet("a b")).toThrow(/Invalid GitHub API path/);
	expect(() => ghGraphqlRead("mutation { x }", [])).toThrow(/read-only GraphQL query/);
});
