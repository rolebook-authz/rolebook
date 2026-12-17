import { afterEach, beforeEach, expect, test, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { NPM_REGISTRY_URL, sha256Hex, sriSha512 } from "../.github/scripts/npm-publish";
import { audit, baseline, checkOutput } from "../scripts/release/audit";
import { remote, system } from "../scripts/release/io";
import {
	approvalSummary,
	core,
	skills,
	website,
	inventoryPath,
	installPath,
	write,
	read,
	recordRelease,
} from "../scripts/release/policy";
import { main, planner, applyRecord, contractManifest } from "../scripts/release/promote";
import { approvedRun, cacheArtifact, digest, verifyRegistry } from "../scripts/release/registry";
import {
	clone,
	propose,
	tag,
	onMain,
	assertReviewed,
	unchanged,
} from "../scripts/release/repositories";

const sha = "a".repeat(40),
	tip = "b".repeat(40),
	merged = "c".repeat(40);
const pkg = "@rolebook/core";
const version = "1.1.0";
const plan = {
	schemaVersion: 1,
	sourceCommit: sha,
	releases: [
		{ name: pkg, directory: ".", type: "minor", oldVersion: "1.0.0", newVersion: version },
	],
};
const run = {
	id: 10,
	path: ".github/workflows/npm-publish.yml",
	event: "workflow_dispatch",
	repository: { full_name: core },
	head_branch: "main",
	head_sha: sha,
	created_at: "2026-01-10",
	display_title: `Publish npm ${sha} (dry run false)`,
	conclusion: "success",
};
const paths = ["/docs/installation", "/docs/agents/skills", "/docs/agents/skills/setup"];
const index = paths.map((path) => `- [Guide](${path})`).join("\n");
const full = `${index}\n| \`${pkg}\` | ${version} |\n(\`rolebook\` ${version})`;
const siteText: Record<string, string> = {
	"/llms.txt": index,
	"/llm.txt": index,
	"/llms-full.txt": full,
	...Object.fromEntries(paths.map((path) => [`${path}.md`, `# Guide (${path})`])),
};
const approval = [{ state: "approved", environments: [{ name: "Release" }] }];
const manifest = { bundle: { version }, skills: { setup: {} } };
const pin = { repository: core, ref: sha };
const quiet = () => spyOn(console, "log").mockImplementation(() => undefined);
let log: ReturnType<typeof quiet>;
const originalSystem = { ...system };
const originalPlanner = { ...planner };
function put(dir: string, path: string, value: unknown) {
	const file = join(dir, path);
	mkdirSync(dirname(file), { recursive: true });
	if (typeof value === "string" || value instanceof Buffer) writeFileSync(file, value);
	else write(file, value);
}
function source(dir: string) {
	put(dir, contractManifest, {
		core: { package: pkg, version: "1.0.0", sourceDigest: "unchanged" },
	});
	put(dir, inventoryPath, { packages: [{ directory: ".", name: pkg, latestPublished: "1.0.0" }] });
	put(dir, installPath, `| \`${pkg}\` | 1.0.0 | subpaths |\n`);
	put(
		dir,
		".github/workflows/npm-publish.yml",
		readFileSync(join(import.meta.dir, "../.github/workflows/npm-publish.yml"), "utf8"),
	);
	put(dir, "skills/manifest.json", manifest);
	put(dir, ".changeset/README.md", "");
	put(dir, "package.json", { name: pkg, version });
	put(dir, "CHANGELOG.md", "Changes  \n\n");
}
function site(dir: string, ref: string) {
	put(dir, ".rolebook/version.json", { ref });
	const out = join(dir, ".vercel/output/static");
	put(out, "index.html", "<html><body>Rolebook home</body></html>");
	for (const [path, value] of Object.entries(siteText)) put(out, path, value);
	return out;
}

// Only the tar reader uses the real operating system. All release writes stay in the fixture.
class Rehearsal {
	// Plan reads the working checkout. Promotion reads the inventory in its simulated clone.
	registryRoot = join(import.meta.dir, "..");
	home = mkdtempSync(join(tmpdir(), "rolebook-rehearsal-"));
	state = join(this.home, ".local/state/rolebook-releases", sha);
	calls: string[] = [];
	scans: { mode: string; input: string }[] = [];
	time = 0;
	fault = "";
	docs = false;
	published = false;
	checks = 0;
	deploys = 0;
	tar: Buffer;
	pulls = new Map<string, Record<string, unknown>>();
	// Earlier PRs of a repository that a newer promotion replaced in `pulls`.
	older: Record<string, unknown>[] = [];
	heads = new Map<string, string>();
	tags = new Map<string, string>();
	// Merge commits that the next `gh pr merge` of a repository creates.
	merges = new Map<string, string>();
	// Commits that are not ancestors of any other commit.
	unrelated = new Set<string>();
	// Skills plugin versions by commit. Other commits report 1.0.0. A base that already carries
	// the generated version needs no skills PR.
	plugins = new Map<string, string>();
	bundleVersion = version;
	pinMoved = false;
	constructor() {
		put(this.home, "package/package.json", {
			name: pkg,
			version,
			publishConfig: { access: "public", provenance: true },
			repository: { url: `https://github.com/${core}` },
		});
		this.tar = execFileSync("tar", ["-czf", "-", "-C", this.home, "package"]);
	}
	release(dir: string) {
		put(dir, "release.patch", "versions");
		put(dir, "tarballs/core.tgz", this.tar);
		put(dir, "release-plan.json", {
			...plan,
			patchSha256: sha256Hex(Buffer.from("versions")),
			artifacts: [{ name: pkg, file: "tarballs/core.tgz", sha256: sha256Hex(this.tar) }],
		});
	}
	response(url: string) {
		const { origin, pathname: path } = new URL(url);
		const json = (value: unknown) => Response.json(value);
		if (this.fault === "offline") return new Response("", { status: 503 });
		if (origin === NPM_REGISTRY_URL) {
			if (path === "/proof") {
				const proof = {
					subject: [
						{
							digest: {
								sha512: Buffer.from(sriSha512(this.tar).slice(7), "base64").toString("hex"),
							},
						},
					],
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
				return json({
					attestations:
						this.fault === "proof"
							? []
							: [
									{
										predicateType: "https://slsa.dev/provenance/v1",
										bundle: {
											dsseEnvelope: {
												payload: Buffer.from(JSON.stringify(proof)).toString("base64"),
											},
										},
									},
								],
				});
			}
			const local = read<{ packages: { name: string; latestPublished: string }[] }>(
				join(this.registryRoot, inventoryPath),
			);
			const name = decodeURIComponent(path.slice(1, -7));
			return json({
				name,
				version:
					this.fault === "registry"
						? "0.1.0"
						: this.published
							? version
							: local.packages.find((r) => r.name === name)?.latestPublished,
				dist: {
					integrity: sriSha512(this.tar),
					attestations: { url: "https://registry.npmjs.org/proof" },
				},
			});
		}
		if (origin === "https://raw.githubusercontent.com") {
			if (path.endsWith(inventoryPath))
				return json({ packages: [{ name: pkg, latestPublished: version }] });
			if (path.endsWith("skills/manifest.json")) return json(manifest);
			if (path.endsWith("plugin.json"))
				return json({ version: this.fault === "plugin" ? "old" : version });
			if (path.endsWith("REQUIREMENTS.json")) return json({ bundle: version });
			throw new Error("Unexpected rehearsal file");
		}
		if (origin !== "https://rolebook.dev") throw new Error("Unexpected rehearsal origin");
		if (path in siteText)
			return new Response(
				this.fault === "markdown" && path.endsWith(".md") ? "stale" : siteText[path],
			);
		return new Response(
			this.fault === "html" ? "home" : `<link href="https://rolebook.dev${path}"><h1>Guide</h1>`,
		);
	}
	gh(args: string[]) {
		const [verb, path = ""] = args;
		const option = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
		const repo = args.includes("-R")
			? option("-R")
			: (args[2]?.split("/").slice(3, 5).join("/") ?? core);
		const issue = `https://github.com/${repo}/pull/1`;
		if (verb === "workflow")
			return this.fault === "dispatch" ? "" : `https://github.com/${core}/actions/runs/10`;
		if (verb === "pr") {
			if (path === "list")
				return this.fault === "ambiguous"
					? [{}, {}]
					: [this.pulls.get(repo), ...this.older].filter(
							(pr) =>
								pr &&
								String(pr.url).startsWith(`https://github.com/${repo}/`) &&
								pr.headRefName === option("--head"),
						);
			if (path === "create") {
				const prior = this.pulls.get(repo);
				if (prior) this.older.push(prior);
				this.pulls.set(repo, {
					url: issue,
					headRefOid: tip,
					baseRefOid: this.heads.get(repo) ?? sha,
					headRefName: option("--head"),
					baseRefName: "main",
					headRepositoryOwner: { login: "rolebook-authz" },
					state: "OPEN",
					mergeStateStatus: "CLEAN",
					reviewDecision: "",
					title: option("--title"),
					body: option("--body"),
				});
				return issue;
			}
			if (path === "view") {
				const pr = this.pulls.get(repo);
				if (this.fault === "drift") return { ...pr, headRefOid: merged };
				if (this.fault === "draft") return { ...pr, isDraft: true };
				if (this.fault === "wait") return { ...pr, mergeStateStatus: "BLOCKED" };
				return pr;
			}
			if (path === "checks")
				return this.fault === "checks"
					? []
					: [
							{ name: "Affected checks", bucket: "pass" },
							{ name: "CI Gate", bucket: "pass" },
						];
			if (path === "merge") {
				expect(option("--match-head-commit")).toBe(tip);
				const commit = this.merges.get(repo) ?? merged;
				this.heads.set(repo, commit);
				if (repo === skills) this.plugins.set(commit, this.bundleVersion);
				this.pulls.set(repo, {
					...this.pulls.get(repo),
					state: "MERGED",
					mergeCommit: { oid: commit },
				});
				return "";
			}
		}
		if (verb !== "api") throw new Error(args.join(" "));
		if (path === "graphql") {
			const empty = { nodes: [], pageInfo: { hasNextPage: false } };
			return {
				data: {
					repository: {
						pullRequest: {
							author: { login: "author" },
							reviewThreads: empty,
							latestReviews: empty,
						},
					},
				},
			};
		}
		if (path === "--paginate") return [{ workflow_runs: [run] }];
		if (path.endsWith("/commits/main"))
			return { sha: this.heads.get(path.split("/").slice(1, 3).join("/")) ?? sha };
		if (path.endsWith("/pulls"))
			return this.fault === "unreviewed"
				? []
				: [
						{
							merged_at: "today",
							base: { ref: "main" },
							merge_commit_sha: path.split("/").at(-2) ?? sha,
						},
					];
		if (path.includes("?branch=main"))
			return { workflow_runs: [{ status: this.fault === "busy" ? "waiting" : "completed" }] };
		if (path.endsWith("/environments/Release"))
			return {
				protection_rules: [{ type: this.fault === "gate" ? "other" : "required_reviewers" }],
			};
		if (path.includes("rolebook-source.json")) return pin;
		if (path.includes("/contents/.plugin"))
			return { version: this.fault === "skill-version" ? version : "1.0.0" };
		if (path.endsWith("/runs/10")) {
			if (this.fault === "pending" || this.checks++ === 0) return { ...run, conclusion: null };
			this.published = true;
			return run;
		}
		if (path.endsWith("/artifacts"))
			return {
				artifacts:
					this.fault === "missing"
						? []
						: [
								{
									id: 2,
									name: "npm-release-prep",
									expired: this.fault === "expired",
									digest: `sha256:${sha256Hex(this.tar)}`,
								},
							],
			};
		if (path.endsWith("/approvals")) return this.fault === "approval" ? [] : approval;
		if (path.endsWith("/status") && this.fault === "html")
			return { statuses: [{ context: "Vercel", state: "success" }] };
		if (path.endsWith("/status"))
			return { statuses: [{ context: "Vercel", state: this.deploys++ ? "success" : "pending" }] };
		throw new Error(path);
	}
	execute = (
		tool: string,
		args: string[],
		options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
	) => {
		const dir = options.cwd ?? this.home;
		const repo = `rolebook-authz/${basename(dir)}`;
		const [verb = "", next = "", third = ""] = args;
		this.calls.push([tool, ...args].join(" "));
		if (tool === "gh") {
			if (next.endsWith("/zip")) return this.fault === "bad-zip" ? Buffer.from("other") : this.tar;
			const value = this.gh(args);
			return typeof value === "string" ? value : JSON.stringify(value);
		}
		if (tool === "git") {
			if (verb === "clone") {
				const target = args.at(-1) ?? "";
				if (target.endsWith("/rolebook")) {
					this.registryRoot = target;
					source(target);
				} else if (target.endsWith("website")) put(target, "rolebook-source.json", pin);
				else mkdirSync(target);
			}
			if (verb === "checkout") this.heads.set(`commit:${repo}`, args.at(-1) ?? sha);
			if (verb === "merge-base" && third === "f".repeat(40) && this.fault === "ancestor")
				throw new Error("Not an ancestor");
			if (verb === "merge-base" && args.slice(2).some((c) => this.unrelated.has(c)))
				throw new Error("Not an ancestor");
			if (verb === "remote") return this.fault === "remote" ? "unknown" : remote(repo);
			if (verb === "rev-parse") {
				if (next === "HEAD") return this.heads.get(`commit:${repo}`) ?? this.heads.get(repo) ?? sha;
				if (next.startsWith(merged) && this.fault === "merge-tree") return "different";
				return this.fault === "tree" ? "different" : "tree";
			}
			if (verb === "commit") {
				this.heads.set(`parent:${repo}`, this.heads.get(`commit:${repo}`) ?? sha);
				this.heads.set(`commit:${repo}`, tip);
			}
			if (verb === "show" && next.startsWith("HEAD:"))
				return JSON.stringify({
					version: this.plugins.get(this.heads.get(`commit:${repo}`) ?? sha) ?? "1.0.0",
				});
			if (verb === "show") return this.heads.get(`parent:${repo}`) ?? sha;
			if (verb === "write-tree") return "tree";
			if (verb === "restore") source(dir);
			if (verb === "tag") this.tags.set(`refs/tags/${third}`, args[3] ?? "");
			if (verb === "ls-remote") {
				const tag = this.tags.get(third.replace(/\^\{\}$/, ""));
				return tag ? `${tag}\t${third}` : "";
			}
			if (verb === "diff") {
				if (next === "--cached" && args.includes("-z")) return "package.json\0CHANGELOG.md\0";
				if (
					next === "--cached" &&
					repo === skills &&
					!this.docs &&
					this.plugins.get(this.heads.get(`commit:${repo}`) ?? sha) !== this.bundleVersion
				)
					return "skills/setup";
				if (next === "--name-only" && args.includes("--") && repo === website && this.pinMoved)
					return "rolebook-source.json";
				if (next === "--name-only" && args.includes("--") && this.fault !== "superseded") return "";
				if (next === "--name-only")
					return this.fault === "runtime"
						? "src/index.ts"
						: this.fault === "changeset"
							? ".changeset/pending.md"
							: this.fault === "superseded"
								? "rolebook-source.json"
								: "skills/src/setup";
			}
			return "";
		}
		if (tool === "bun") {
			if (args.includes("release-check")) this.published = true;
			if (args.includes("release-check"))
				put(dir, "skills/.release/receipt.json", { bundleVersion: this.bundleVersion });
			if (repo === website && next === "build") {
				const out = site(dir, read<{ ref: string }>(join(dir, "rolebook-source.json")).ref);
				if (options.env?.LOCAL_PAGES && this.fault === "navigation")
					put(out, "llms-full.txt", "old");
			}
			return "";
		}
		if (tool === "npm") {
			put(dir, "node_modules/@rolebook/core/package.json", { version });
			return "";
		}
		if (tool === "tar") return execFileSync("tar", args, { encoding: "utf8" });
		if (tool === "unzip") {
			if (verb === "-Z1") return "release-plan.json\nrelease.patch\ntarballs/core.tgz";
			this.release(dir);
			return "";
		}
		if (["surface", "homepage", "pr"].includes(verb)) {
			this.scans.push({ mode: verb, input: options.input ?? "" });
			return "";
		}
		throw new Error(tool);
	};
}
let host: Rehearsal;
beforeEach(() => {
	host = new Rehearsal();
	log = quiet();
	Object.assign(system, {
		home: () => host.home,
		execFileSync: host.execute,
		fetch: async (url: string) => host.response(url),
		now: () => host.time,
		delay: async (ms: number) => {
			host.time += ["pending", "wait", "html"].includes(host.fault) ? 7200000 : ms;
			if (host.time > 10000000) throw new Error("Unexpected retry");
		},
	});
	Object.assign(planner, {
		loadReleasePlan: async () => ({
			staging: join(host.home, "staging"),
			document:
				host.fault === "deferred"
					? { ...plan, refused: "pending predecessor" }
					: host.docs
						? { ...plan, releases: [] }
						: plan,
		}),
		prepareRelease: async (_dir: string, out: string) => {
			host.release(out);
			return plan;
		},
		publishRelease: async (options: { dryRun: boolean }) => {
			expect(options.dryRun).toBe(true);
		},
	});
});
afterEach(() => {
	log.mockRestore();
	Object.assign(system, originalSystem);
	Object.assign(planner, originalPlanner);
	rmSync(host.home, { recursive: true, force: true });
});

test("the rehearsal serves npm metadata only from the HTTPS registry origin", async () => {
	const path = `/${encodeURIComponent(pkg)}/latest`;
	expect(await host.response(`https://registry.npmjs.org${path}`).json()).toMatchObject({
		name: pkg,
	});
	for (const origin of [
		"https://registry.npmjs.org.example.test",
		"https://example.test/registry.npmjs.org",
		"http://registry.npmjs.org",
		"https://registry.npmjs.org:9443",
	]) {
		expect(() => host.response(origin + path)).toThrow("Unexpected rehearsal origin");
	}
});

test("record a Core version bump without refreshing decision evidence", () => {
	const dir = join(host.home, "rolebook");
	source(dir);
	host.release(dir);
	applyRecord(dir, dir, "2026-01-10");
	expect(host.calls.indexOf("git update-index --refresh")).toBeGreaterThanOrEqual(0);
	expect(host.calls.indexOf("git update-index --refresh")).toBeLessThan(
		host.calls.findIndex((c) => c.startsWith("git apply --index")),
	);
	expect(read(join(dir, contractManifest))).toEqual({
		core: { package: pkg, version, sourceDigest: "unchanged" },
	});
	expect(host.calls).toContain(
		"bun packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts --check",
	);
	expect(host.calls).toContain(`git add -- ${contractManifest}`);
	source(dir);
	put(dir, contractManifest, { core: { package: pkg, version: "0.9.0" } });
	expect(() => applyRecord(dir, dir, "2026-01-10")).toThrow(/Stale decision-contract/);
});

test("resume advances to a reviewed post-record main commit and rejects runtime or changeset drift", async () => {
	const followup = "d".repeat(40);
	put(host.state, "candidate.json", {
		sha,
		kind: "publish",
		site: sha,
		bundle: sha,
		digest: digest(plan),
		run: "10",
	});
	host.pulls.set(core, {
		url: `https://github.com/${core}/pull/1`,
		headRefOid: tip,
		baseRefOid: sha,
		headRefName: `release/npm-${sha}`,
		baseRefName: "main",
		headRepositoryOwner: { login: "rolebook-authz" },
		state: "MERGED",
		mergeCommit: { oid: merged },
		isDraft: false,
		mergeStateStatus: "CLEAN",
		reviewDecision: "",
		title: `Record npm release ${sha.slice(0, 12)}`,
		body: `Record the [verified packages](https://github.com/${core}/actions/runs/10) and update the [installation table](docs/site/installation.mdx).`,
	});
	host.tags.set(`refs/tags/npm-2026-01-10-${sha.slice(0, 12)}`, sha);
	host.heads.set(core, followup);
	for (const fault of ["runtime", "changeset"] as const) {
		host.fault = fault;
		host.checks = 1;
		await expect(main(["resume", sha])).rejects.toThrow(/Runtime, changesets or inventory/);
		expect(host.pulls.has(skills)).toBe(false);
	}
	host.fault = "";
	host.checks = 1;
	host.calls.length = 0;
	await main(["resume", sha]);
	expect(
		host.calls.indexOf("git restore --source=HEAD --staged --worktree -- ."),
	).toBeGreaterThanOrEqual(0);
	expect(host.calls.indexOf("git restore --source=HEAD --staged --worktree -- .")).toBeLessThan(
		host.calls.indexOf(`git checkout --quiet --detach ${merged}`),
	);
	expect(host.calls).toContain(`gh api repos/${core}/commits/${followup}/pulls`);
	expect(host.calls).toContain(`git checkout --quiet --detach ${followup}`);
	expect(read<{ record: string }>(baseline()).record).toBe(followup);
	expect(host.pulls.get(skills)?.body).toContain(`Source ${followup}.`);
	expect(host.pulls.get(website)?.headRefName).toBe(`release/docs-${followup}`);
});

test("rehearse a full release from the protected workflow through the production audit", async () => {
	await main(["publish", sha]);
	expect([...host.pulls.keys()]).toEqual([core, skills, website]);
	expect(host.tags.get("refs/tags/npm-2026-01-10-aaaaaaaaaaaa")).toBe(sha);
	expect(host.tags.get("refs/tags/v1.1.0")).toBe(merged);
	expect(read<{ record: string }>(baseline()).record).toBe(merged);
	expect(host.calls.filter((c) => c.startsWith("gh workflow"))).toHaveLength(1);
	expect(host.calls.findIndex((c) => c.startsWith("gh pr create"))).toBeGreaterThan(
		host.calls.findIndex((c) => c.endsWith("/approvals")),
	);
	expect(host.calls.at(-1)).toContain("commits/main");
});
test("plan reads only, and docs promotion skips publication", async () => {
	await main(["plan"]);
	expect(host.calls.every((c) => c.startsWith("git rev-parse"))).toBe(true);
	host.docs = true;
	await main(["docs", sha]);
	expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	expect(host.pulls.size).toBe(0);
	await expect(main(["resume", sha, "10"])).rejects.toThrow(/no workflow/);
});
test("a deferred query release stays visible in the plan and cannot start promotion", async () => {
	host.fault = "deferred";
	const warn = spyOn(console, "warn").mockImplementation(() => undefined);
	try {
		await main(["plan"]);
		expect(warn).toHaveBeenCalledWith("Release deferred: pending predecessor");
		for (const kind of ["publish", "docs"]) {
			await expect(main([kind, sha])).rejects.toThrow("Release deferred: pending predecessor");
		}
		expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	} finally {
		warn.mockRestore();
	}
});

test("resume after dispatch lost the ID, without dispatching a replacement", async () => {
	host.fault = "dispatch";
	await expect(main(["publish", sha])).rejects.toThrow(/outcome unknown/);
	host.fault = "";
	await main(["resume", sha]);
	expect(host.calls.filter((c) => c.startsWith("gh workflow"))).toHaveLength(1);
	expect(read<{ run: string }>(join(host.state, "candidate.json")).run).toBe("10");
});
for (const [fault, error] of [
	["busy", "already dispatched"],
	["gate", "reviewer gate"],
	["registry", "differs from"],
	["skill-version", "Skill inputs changed"],
	["approval", "Missing Release approval"],
	["proof", "Unexpected provenance"],
	["navigation", "Navigation flags"],
] as const)
	test(`promotion blocks ${fault}`, async () => {
		host.fault = fault;
		await expect(main(["publish", sha])).rejects.toThrow(error);
		expect(host.pulls.has(website)).toBe(false);
	});
test("refuse runtime changes in docs mode and missing installation rows", async () => {
	await expect(main(["docs", sha])).rejects.toThrow(/Pending npm/);
	host.docs = true;
	host.fault = "runtime";
	await expect(main(["docs", sha])).rejects.toThrow(/Runtime/);
	source(host.home);
	put(host.home, installPath, "");
	expect(() => recordRelease(host.home, plan, "2026-01-10")).toThrow(/installation row/);
});

test("repeat a merged promotion and reject changed content or a superseding release", async () => {
	const dir = join(host.home, "rolebook");
	const submit = () => propose(dir, core, sha, "release/test", "Record", "Guide");
	expect(await submit()).toBe(merged);
	host.heads.set(core, "d".repeat(40));
	expect(await submit()).toBe(merged);
	expect(host.calls.filter((c) => c.startsWith("git push"))).toHaveLength(1);
	expect(() => unchanged(core, sha)).toThrow(/main moved/);
	host.fault = "tree";
	await expect(submit()).rejects.toThrow(/Existing promotion/);
	host.fault = "superseded";
	for (const repo of [core, skills, website]) {
		host.heads.set(repo, merged);
		expect(() => onMain(dir, repo, sha)).toThrow(/supersedes/);
	}
});

test("reject ambiguous, drifted, blocked, unreviewed and mismatched PRs", async () => {
	const dir = join(host.home, "rolebook");
	host.fault = "unreviewed";
	expect(() => assertReviewed(sha)).toThrow(/reviewed/);
	host.fault = "remote";
	expect(() => clone(host.home, core, sha)).toThrow(/destination/);
	for (const [fault, error] of [
		["ambiguous", "Ambiguous"],
		["tree", "Commit differs"],
		["draft", "Review required"],
		["drift", "PR changed"],
		["checks", "checks missing"],
		["wait", "pending"],
		["merge-tree", "Unexpected merged"],
	] as const) {
		host.fault = fault;
		host.pulls.clear();
		await expect(propose(dir, core, sha, "release/test", "Record", "Guide")).rejects.toThrow(error);
	}
});

test("tag creation can be retried only for the same target or matching skills tree", () => {
	const dir = join(host.home, "rolebook-skills");
	tag(dir, skills, "v1", sha);
	tag(dir, skills, "v1", sha);
	expect(() => tag(dir, skills, "v1", merged)).toThrow(/Conflicting tag/);
	tag(dir, skills, "v1", merged, merged, true);
	expect(host.calls.filter((c) => c.startsWith("git push"))).toHaveLength(1);
});

test("timeouts and failed live validation never create another dispatch", async () => {
	host.fault = "pending";
	await expect(main(["publish", sha])).rejects.toThrow(/Approval or publication/);
	host.time = 0;
	host.checks = 1;
	host.fault = "html";
	await expect(main(["resume", sha])).rejects.toThrow(/Unexpected guide/);
	expect(host.calls.filter((c) => c.startsWith("gh workflow"))).toHaveLength(1);
});

test("cache and registry validation reject missing, expired and modified archives", async () => {
	const dir = host.home;
	host.fault = "expired";
	expect(() => cacheArtifact(dir, "/runs/10")).toThrow(/ambiguous/);
	host.fault = "bad-zip";
	expect(() => cacheArtifact(dir, "/runs/10")).toThrow(/digest mismatch/);
	host.fault = "missing";
	await expect(approvedRun(dir, dir, "10", sha, digest(plan))).rejects.toThrow(
		/Missing release archive/,
	);
	host.release(dir);
	expect(approvalSummary(read(join(dir, "release-plan.json")))).toContain(
		`SHA-256: ${sha256Hex(host.tar)}`,
	);
	host.fault = "offline";
	await expect(verifyRegistry(dir, sha, "10")).rejects.toThrow(/HTTP 503/);
	source(dir);
	put(dir, ".changeset/pending.md", "pending");
	expect(() => applyRecord(dir, dir, "2026-01-10")).toThrow(/Unconsumed/);
});

test("reject a stale live site, bad guide or build from another commit", async () => {
	host.published = true;
	const dir = host.home;
	const output = site(dir, sha);
	expect(() => checkOutput(dir, merged)).toThrow(/another revision/);
	for (const [fault, error] of [
		["offline", "503"],
		["plugin", "bundle"],
		["markdown", "Missing guide"],
		["html", "Unexpected guide"],
		["registry", "package drift"],
	] as const) {
		host.fault = fault;
		await expect(audit(output)).rejects.toThrow(error);
	}
	host.fault = "";
	put(output, "llms.txt", "stale");
	await expect(audit(output)).rejects.toThrow(/content mismatch/);
	put(dirname(baseline()), "verified.json", { fingerprint: "old" });
	await expect(audit()).rejects.toThrow(/verified promotion/);
});

test("routes only the root homepage to homepage mode and keeps other content in surface mode", async () => {
	host.published = true;
	const dir = host.home;
	const output = site(dir, sha);
	put(output, "docs/index.html", "<html><body>Nested docs index</body></html>");
	put(output, "how-it-works/index.html", "<html><body>How it works</body></html>");

	checkOutput(dir, sha);
	expect(host.scans.map((scanResult) => scanResult.mode)).toEqual(["homepage", "surface"]);
	const [builtHome, builtSurface] = host.scans;
	expect(builtHome?.input).toContain("index.html\n<html><body>Rolebook home</body></html>");
	expect(builtHome?.input).not.toContain("Nested docs index");
	expect(builtHome?.input).not.toContain("How it works");
	expect(builtSurface?.input).not.toContain("Rolebook home");
	expect(builtSurface?.input).toContain("Nested docs index");
	expect(builtSurface?.input).toContain("How it works");
	expect(builtSurface?.input).toContain("llms.txt");

	host.scans = [];
	await audit(output);
	expect(host.scans.map((scanResult) => scanResult.mode)).toEqual(["homepage", "surface"]);
	const [liveHome, liveSurface] = host.scans;
	expect(liveHome?.input).toBe('<link href="https://rolebook.dev/"><h1>Guide</h1>');
	expect(liveSurface?.input).toContain(
		'<link href="https://rolebook.dev/how-it-works"><h1>Guide</h1>',
	);
	expect(liveSurface?.input).not.toContain('<link href="https://rolebook.dev/"><h1>Guide</h1>');
});

test("resume reuses a merged skills PR when main advances and rejects non-ancestor or tampered skill sources", async () => {
	const followup = "d".repeat(40);
	const mergedSkills = "e".repeat(40);
	const branch = `release/v${version}`;
	put(host.state, "candidate.json", {
		sha,
		kind: "publish",
		site: sha,
		bundle: sha,
		digest: digest(plan),
		run: "10",
	});
	host.pulls.set(core, {
		url: `https://github.com/${core}/pull/1`,
		headRefOid: tip,
		baseRefOid: sha,
		headRefName: `release/npm-${sha}`,
		baseRefName: "main",
		headRepositoryOwner: { login: "rolebook-authz" },
		state: "MERGED",
		mergeCommit: { oid: merged },
		isDraft: false,
		mergeStateStatus: "CLEAN",
		reviewDecision: "",
		title: `Record npm release ${sha.slice(0, 12)}`,
		body: `Record the [verified packages](https://github.com/${core}/actions/runs/10) and update the [installation table](docs/site/installation.mdx).`,
	});
	const skillsPull = {
		url: `https://github.com/${skills}/pull/4`,
		headRefOid: tip,
		baseRefOid: sha,
		headRefName: branch,
		baseRefName: "main",
		headRepositoryOwner: { login: "rolebook-authz" },
		state: "MERGED",
		mergeCommit: { oid: mergedSkills },
		isDraft: false,
		mergeStateStatus: "CLEAN",
		reviewDecision: "",
		title: `Release Rolebook skills v${version}`,
		body: `Verified the [agent skills](https://rolebook.dev/docs/agents/skills) against the published npm packages. Source ${merged}.`,
	};
	host.pulls.set(skills, { ...skillsPull });
	host.tags.set(`refs/tags/npm-2026-01-10-${sha.slice(0, 12)}`, sha);
	host.tags.set(`refs/tags/v${version}`, mergedSkills);
	host.heads.set(core, followup);
	host.heads.set(skills, mergedSkills);

	host.pulls.set(skills, {
		...skillsPull,
		body: `Verified the [agent skills](https://rolebook.dev/docs/agents/skills) against the published npm packages. Source ${"f".repeat(40)}.`,
	});
	host.fault = "ancestor";
	host.checks = 1;
	await expect(main(["resume", sha])).rejects.toThrow(/Promotion PR changed/);

	host.pulls.set(skills, { ...skillsPull, body: "Unexpected skills PR body" });
	host.fault = "";
	host.checks = 1;
	await expect(main(["resume", sha])).rejects.toThrow(/Promotion PR changed/);

	host.pulls.set(skills, { ...skillsPull });
	host.checks = 1;
	host.calls.length = 0;
	await main(["resume", sha]);
	expect(read<{ record: string; bundle: string }>(baseline())).toMatchObject({
		record: followup,
		bundle: mergedSkills,
	});
	expect(host.calls).not.toContain(
		`gh pr create -R ${skills} --head ${branch} --base main --title Release Rolebook skills v${version} --body ${skillsPull.body}`,
	);
});

const followup = "d".repeat(40);
const movedSite = "9".repeat(40);
const laterSite = "8".repeat(40);
const mergedSkills = "e".repeat(40);
const nextSkills = "6".repeat(40);
const recordPull = {
	url: `https://github.com/${core}/pull/1`,
	headRefOid: tip,
	baseRefOid: sha,
	headRefName: `release/npm-${sha}`,
	baseRefName: "main",
	headRepositoryOwner: { login: "rolebook-authz" },
	state: "MERGED",
	mergeCommit: { oid: merged },
	isDraft: false,
	mergeStateStatus: "CLEAN",
	reviewDecision: "",
	title: `Record npm release ${sha.slice(0, 12)}`,
	body: `Record the [verified packages](https://github.com/${core}/actions/runs/10) and update the [installation table](docs/site/installation.mdx).`,
};
type Candidate = { siteBase?: string; skillsBase?: string };
const candidate = () => read<Candidate>(join(host.state, "candidate.json"));
// Published and recorded: resume continues with the skills and website promotions.
function recorded(state: Candidate = {}) {
	put(host.state, "candidate.json", {
		sha,
		kind: "publish",
		site: sha,
		bundle: sha,
		digest: digest(plan),
		run: "10",
		...state,
	});
	host.pulls.set(core, { ...recordPull });
	host.tags.set(`refs/tags/npm-2026-01-10-${sha.slice(0, 12)}`, sha);
	host.heads.set(core, merged);
	host.merges.set(skills, mergedSkills);
	host.checks = 1;
}
async function resume() {
	host.time = 0;
	host.deploys = 0;
	await main(["resume", sha]);
}

test("resume proposes the website pin on a newer website main that keeps the pin", async () => {
	recorded();
	host.heads.set(website, movedSite);
	await resume();
	expect(host.pulls.get(website)).toMatchObject({
		baseRefOid: movedSite,
		headRefName: `release/docs-${merged}`,
		state: "MERGED",
	});
	expect(host.calls).toContain(`git merge-base --is-ancestor ${sha} ${movedSite}`);
	expect(host.calls).toContain(`git diff --name-only ${sha} ${movedSite} -- rolebook-source.json`);
	expect(host.calls).toContain(`git checkout --quiet --detach ${movedSite}`);
	expect(candidate().siteBase).toBe(movedSite);
	expect(read<{ record: string; deploy: string }>(baseline())).toMatchObject({
		record: merged,
		deploy: merged,
	});
});

test("resume refuses a website main that left the release base or changed the pin", async () => {
	recorded();
	host.heads.set(website, movedSite);
	host.unrelated.add(movedSite);
	await expect(resume()).rejects.toThrow(/no longer descends/);
	host.unrelated.clear();
	host.pinMoved = true;
	await expect(resume()).rejects.toThrow(/pin changed/);
	expect(host.pulls.has(website)).toBe(false);
	expect(candidate().siteBase).toBeUndefined();
	expect(host.calls.some((c) => c.startsWith("git push origin") && c.includes("docs-"))).toBe(
		false,
	);

	// A crash between pushing the pin branch and opening its PR keeps the branch's base.
	host.pinMoved = false;
	host.tags.set(`refs/heads/release/docs-${merged}`, tip);
	await expect(resume()).rejects.toThrow(/rolebook-website main moved/);
	expect(candidate().siteBase).toBeUndefined();
	expect(host.pulls.has(website)).toBe(false);
});

test("a website base is recomputed until its PR exists, then kept through review and merge", async () => {
	recorded();
	host.heads.set(website, movedSite);
	// Crash after saving the base and before proposing.
	host.fault = "navigation";
	await expect(resume()).rejects.toThrow(/Navigation flags/);
	expect(candidate().siteBase).toBe(movedSite);
	expect(host.pulls.has(website)).toBe(false);

	host.heads.set(website, laterSite);
	host.fault = "wait";
	await expect(resume()).rejects.toThrow(/still pending/);
	expect(candidate().siteBase).toBe(laterSite);
	expect(host.pulls.get(website)).toMatchObject({ baseRefOid: laterSite, state: "OPEN" });

	// Main moves while the reviewed PR is open: never rebase it.
	host.fault = "";
	host.heads.set(website, movedSite);
	await expect(resume()).rejects.toThrow(/main moved/);
	expect(candidate().siteBase).toBe(laterSite);
	expect(host.calls.some((c) => c.startsWith(`gh pr merge https://github.com/${website}/`))).toBe(
		false,
	);

	// Someone merges it after resolving the conflict by hand: resume adopts only our merge.
	host.pulls.set(website, {
		...host.pulls.get(website),
		state: "MERGED",
		mergeCommit: { oid: merged },
	});
	host.heads.set(website, merged);
	await resume();
	expect(read<{ deploy: string }>(baseline()).deploy).toBe(merged);
	expect(candidate().siteBase).toBe(laterSite);
});

test("state without a saved website base reuses a merged pin PR on the original base", async () => {
	recorded();
	const pr = {
		...recordPull,
		url: `https://github.com/${website}/pull/3`,
		headRefName: `release/docs-${merged}`,
		title: `Promote Rolebook documentation ${merged.slice(0, 12)}`,
		body: `Pin the [documentation](https://rolebook.dev/docs) and generated agent guides to ${merged}. Verified both navigation configurations, links, Markdown and LLM output.`,
	};
	host.pulls.set(website, pr);
	host.heads.set(website, movedSite);
	await resume();
	expect(host.calls.some((c) => c.startsWith(`gh pr create -R ${website}`))).toBe(false);
	expect(candidate().siteBase).toBeUndefined();
	expect(read<{ deploy: string }>(baseline()).deploy).toBe(movedSite);
	// The merged PR's content changed: refuse.
	host.fault = "merge-tree";
	await expect(resume()).rejects.toThrow(/Unexpected merged content/);
});

test("resume proposes a newer skills version from the saved merged skills commit", async () => {
	recorded();
	host.fault = "navigation";
	await expect(resume()).rejects.toThrow(/Navigation flags/);
	expect(host.tags.get(`refs/tags/v${version}`)).toBe(mergedSkills);
	expect(candidate().skillsBase).toBe(mergedSkills);

	// A second resume with the same source finds the bundle already on skills main.
	host.fault = "navigation";
	await expect(resume()).rejects.toThrow(/Navigation flags/);
	expect(host.pulls.get(skills)?.headRefName).toBe(`release/v${version}`);

	host.fault = "";
	host.heads.set(core, followup);
	host.bundleVersion = "1.2.0";
	host.merges.set(skills, nextSkills);
	await resume();
	expect(host.pulls.get(skills)).toMatchObject({
		headRefName: "release/v1.2.0",
		baseRefOid: mergedSkills,
		state: "MERGED",
	});
	expect(host.pulls.get(skills)?.body).toContain(`Source ${followup}.`);
	expect(host.tags.get("refs/tags/v1.2.0")).toBe(nextSkills);
	expect(candidate().skillsBase).toBe(nextSkills);
	expect(read<{ record: string; bundle: string }>(baseline())).toMatchObject({
		record: followup,
		bundle: nextSkills,
	});
});

test("a skills promotion refuses skills main other than the saved base or its own merge", async () => {
	// Saved base, but skills main moved to an unrelated commit.
	recorded({ skillsBase: mergedSkills });
	host.plugins.set(mergedSkills, version);
	host.heads.set(skills, "5".repeat(40));
	host.heads.set(core, followup);
	host.bundleVersion = "1.2.0";
	await expect(resume()).rejects.toThrow(/rolebook-skills main moved/);
	expect(host.pulls.has(skills)).toBe(false);
	expect(candidate().skillsBase).toBe(mergedSkills);

	// A saved value that is not a commit SHA.
	recorded({ skillsBase: "main" });
	await expect(resume()).rejects.toThrow(/full lowercase commit SHA/);
});

test("state without a saved skills base reuses its merged PR but refuses a newer version", async () => {
	recorded();
	host.pulls.set(skills, {
		...recordPull,
		url: `https://github.com/${skills}/pull/4`,
		headRefName: `release/v${version}`,
		mergeCommit: { oid: mergedSkills },
		title: `Release Rolebook skills v${version}`,
		body: `Verified the [agent skills](https://rolebook.dev/docs/agents/skills) against the published npm packages. Source ${merged}.`,
	});
	host.plugins.set(mergedSkills, version);
	host.heads.set(skills, mergedSkills);
	host.tags.set(`refs/tags/v${version}`, mergedSkills);
	host.heads.set(core, followup);
	host.bundleVersion = "1.2.0";
	// Crash between the merge and saving it, then a newer bundle lands: refuse, never guess.
	await expect(resume()).rejects.toThrow(/rolebook-skills main moved/);
	expect(host.pulls.get(skills)?.headRefName).toBe(`release/v${version}`);
	expect(candidate().skillsBase).toBeUndefined();

	// The same source reuses the merged PR and saves its merge commit.
	host.bundleVersion = version;
	host.heads.set(core, merged);
	host.fault = "navigation";
	await expect(resume()).rejects.toThrow(/Navigation flags/);
	expect(candidate().skillsBase).toBe(mergedSkills);
});
