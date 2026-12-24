import { afterEach, beforeEach, describe, expect, test, spyOn } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { NPM_REGISTRY_URL, sha256Hex, sriSha512 } from "../.github/scripts/npm-publish";
import { audit, baseline, checkOutput } from "../scripts/release/audit";
import { apiGet, fetchText, remote, system } from "../scripts/release/io";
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
	assertHeld,
	clone,
	propose,
	tag,
	onMain,
	assertReviewed,
	type Target,
	unchanged,
} from "../scripts/release/repositories";

const sha = "a".repeat(40),
	tip = "b".repeat(40),
	merged = "c".repeat(40);
const direct: Target = {
	repo: core,
	mode: "direct",
	checks: ["Affected checks", "CI Gate"],
	hold: false,
};
const throughQueue: Target = { ...direct, mode: "queue", hold: true };
const pair = `record:${sha}:${tip}`;
const group = "f0".repeat(20);
const goodTree = "d0".repeat(20);
const otherTree = "d1".repeat(20);
const pkg = "@rolebook/core";
const version = "1.1.0";
const plan = {
	schemaVersion: 1,
	sourceCommit: sha,
	releases: [
		{
			name: pkg,
			directory: ".",
			type: "minor",
			oldVersion: "1.0.0",
			newVersion: version,
			changesetIds: ["core-minor"],
		},
	],
};
const waveTag = `npm-2026-01-10-${sha.slice(0, 12)}`;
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

type QueueEntry = {
	id: string;
	position: number;
	state: string;
	enqueuedAt: string;
	enqueuer: { login: string } | null;
	baseCommit: { oid: string } | null;
	headCommit: { oid: string; tree: { oid: string }; parents: { nodes: { oid: string }[] } } | null;
};
const groupCommit = (oid = group, tree = goodTree, parents = [sha, tip]) => ({
	oid,
	tree: { oid: tree },
	parents: { nodes: parents.map((parent) => ({ oid: parent })) },
});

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
	// GitHub Releases of the source repository, newest last.
	releases: Record<string, unknown>[] = [];
	// Commits that are not ancestors of any other commit.
	unrelated = new Set<string>();
	// Skills plugin versions by commit. Other commits report 1.0.0. A base that already carries
	// the generated version needs no skills PR.
	plugins = new Map<string, string>();
	bundleVersion = version;
	// Website pin refs by commit. Other commits pin `sha`. A pin PR's merge pins its record.
	pins = new Map<string, string>();
	// Trees by commit. Other commits share one tree.
	trees = new Map<string, string>();
	// Parents by commit, for merges through the queue.
	parents = new Map<string, string>();
	// The longest simulated time a test may take.
	limit = 10_000_000;
	// Repositories whose main has a merge queue, and the source repository's branch rules.
	queues = new Set<string>();
	rule: Record<string, unknown> = {
		merge_method: "MERGE",
		grouping_strategy: "ALLGREEN",
		max_entries_to_build: 2,
		check_response_timeout_minutes: 120,
	};
	required = ["Affected checks", "CI Gate"];
	rulePages?: unknown;
	holdValue: string | undefined;
	// Authorizes the record as soon as its pull request exists, like a person who acts promptly.
	authorize = true;
	entry: QueueEntry | null = null;
	others: string[] = [];
	removals: { createdAt: string; reason: string | null }[] = [];
	armed = false;
	// Reads of an entry before its group merges.
	builds = 2;
	queueReads = 0;
	// Changes the host before a pull request is read, by the number of the read.
	beforeRead?: ((n: number) => void) | undefined;
	// Changes one response without changing the host.
	respond?: ((repository: any, n: number) => unknown) | undefined;
	onEnqueue?: (() => unknown) | undefined;
	onDequeue?: (() => unknown) | undefined;
	now = () => new Date(this.time).toISOString();
	enqueue(login = "coordinator", id = "MQE_1") {
		this.entry = {
			id,
			position: 1,
			state: "AWAITING_CHECKS",
			enqueuedAt: this.now(),
			enqueuer: { login },
			baseCommit: { oid: sha },
			headCommit: groupCommit(),
		};
		return this.entry;
	}
	leave(reason: string | null) {
		this.entry = null;
		// GitHub's times have a resolution of one second.
		this.removals.push({ createdAt: new Date(this.time + 1000).toISOString(), reason });
	}
	land(commit = merged) {
		this.leave("merged");
		this.heads.set(core, commit);
		this.parents.set(commit, `${sha} ${tip}`);
		this.pulls.set(core, {
			...this.pulls.get(core),
			state: "MERGED",
			mergeCommit: { oid: commit },
		});
	}
	repository(repo: string, wantPull: boolean) {
		let n = 0;
		if (wantPull && repo === core) {
			n = ++this.queueReads;
			this.beforeRead?.(n);
			if (this.entry && this.builds-- <= 0) this.land();
		}
		const pr = this.pulls.get(repo);
		const on = this.queues.has(repo);
		const own =
			repo === core && this.entry
				? [
						{
							id: this.entry.id,
							position: this.entry.position,
							enqueuedAt: this.entry.enqueuedAt,
							url: String(pr?.url),
						},
					]
				: [];
		const others = this.others.map((url, n) => ({
			id: `MQE_other_${n}`,
			position: n + 1 + (this.entry && this.entry.position <= n + 1 ? 1 : 0),
			url,
		}));
		const nodes = [...own, ...others].map(({ id, position, url, ...rest }) => ({
			id,
			position,
			...rest,
			pullRequest: { id: "PR", url },
		}));
		const totalCount = Math.max(
			nodes.length,
			repo === core && this.entry ? this.entry.position : 0,
		);
		const read = {
			nameWithOwner: repo,
			mergeQueue: on ? { entries: { totalCount, nodes } } : null,
			...(wantPull && {
				pullRequest: {
					id: `PR_${repo}`,
					isDraft: false,
					isCrossRepository: false,
					repository: { nameWithOwner: repo },
					mergeCommit: null,
					...pr,
					isMergeQueueEnabled: on,
					isInMergeQueue: repo === core && this.entry !== null,
					autoMergeRequest: this.armed ? { enabledAt: "today" } : null,
					mergeQueueEntry: repo === core ? this.entry : null,
					timelineItems: { nodes: this.removals.slice(-1) },
				},
			}),
		};
		return this.respond && repo === core ? this.respond(structuredClone(read), n) : read;
	}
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
	gh(args: string[], input = "") {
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
				if (repo === core && this.authorize && this.queues.has(core)) this.holdValue = pair;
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
				const docs = /^release\/docs-([0-9a-f]{40})$/.exec(
					String(this.pulls.get(repo)?.headRefName),
				);
				if (repo === website && docs?.[1]) this.pins.set(commit, docs[1]);
				this.pulls.set(repo, {
					...this.pulls.get(repo),
					state: "MERGED",
					mergeCommit: { oid: commit },
				});
				return "";
			}
		}
		if (verb === "release" && path === "create") {
			if (this.fault === "release") throw new Error("release unavailable");
			this.releases.push({
				tag_name: args[2],
				name: option("--title"),
				body: input,
				draft: false,
				prerelease: false,
				assets: [],
			});
			return "";
		}
		if (verb !== "api") throw new Error(args.join(" "));
		if (path === "graphql") {
			const field = (name: string) =>
				args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
			const query = field("query");
			if (query.includes("enqueuePullRequest")) {
				expect(query).not.toContain("jump");
				expect([field("id"), field("head")]).toEqual([`PR_${core}`, tip]);
				if (this.onEnqueue) return this.onEnqueue();
				const { id, enqueuedAt } = this.enqueue();
				return { data: { enqueuePullRequest: { mergeQueueEntry: { id, enqueuedAt } } } };
			}
			if (query.includes("dequeuePullRequest")) {
				expect(field("id")).toBe(`PR_${core}`);
				if (this.onDequeue) return this.onDequeue();
				this.leave("manual");
				return { data: { dequeuePullRequest: { mergeQueueEntry: null } } };
			}
			if (query.includes("mergeQueue("))
				return {
					data: {
						repository: this.repository(
							`${field("owner")}/${field("name")}`,
							field("pull") === "true",
						),
					},
				};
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
		if (path === "--paginate" && args.includes(`repos/${core}/releases?per_page=100`))
			return [this.releases];
		if (path === "--paginate" && args.some((arg) => arg.includes("/rules/branches/main")))
			return (
				this.rulePages ?? [
					[{ type: "deletion" }],
					[
						{
							type: "required_status_checks",
							parameters: { required_status_checks: this.required.map((context) => ({ context })) },
						},
						...(this.queues.has(core) ? [{ type: "merge_queue", parameters: this.rule }] : []),
					],
				]
			);
		if (path.endsWith("/actions/variables/MERGE_QUEUE_HOLD")) {
			if (this.holdValue === undefined)
				throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
			return { value: this.holdValue };
		}
		if (path === "--paginate") return [{ workflow_runs: [run] }];
		if (path === `repos/${core}/releases/latest`)
			return this.releases.at(-1) ?? { tag_name: "v1.0.0" };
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
			const value = this.gh(args, options.input);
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
			if (verb === "checkout") {
				const commit = args.at(-1) ?? sha;
				this.heads.set(`commit:${repo}`, commit);
				if (repo === website)
					put(dir, "rolebook-source.json", { ...pin, ref: this.pins.get(commit) ?? sha });
			}
			if (verb === "merge-base" && third === "f".repeat(40) && this.fault === "ancestor")
				throw new Error("Not an ancestor");
			if (verb === "merge-base" && args.slice(2).some((c) => this.unrelated.has(c)))
				throw new Error("Not an ancestor");
			if (verb === "remote") return this.fault === "remote" ? "unknown" : remote(repo);
			if (verb === "rev-parse" && next.endsWith("^2"))
				return (this.parents.get(next.slice(0, -2)) ?? "").split(" ")[1] ?? "";
			if (verb === "rev-parse") {
				if (next === "HEAD") return this.heads.get(`commit:${repo}`) ?? this.heads.get(repo) ?? sha;
				if (next.startsWith(merged) && this.fault === "merge-tree") return otherTree;
				const tree = this.trees.get(next.replace(/\^\{tree\}$/, ""));
				if (tree) return tree;
				return this.fault === "tree" ? otherTree : goodTree;
			}
			if (verb === "commit") {
				this.heads.set(`parent:${repo}`, this.heads.get(`commit:${repo}`) ?? sha);
				this.heads.set(`commit:${repo}`, tip);
			}
			if (verb === "show" && next.startsWith("HEAD:"))
				return JSON.stringify({
					version: this.plugins.get(this.heads.get(`commit:${repo}`) ?? sha) ?? "1.0.0",
				});
			if (verb === "show" && next === `${sha}:.changeset/core-minor.md`)
				return `---\n"${pkg}": minor\n---\n\nAdd a thing.`;
			if (verb === "ls-tree") return args.at(-1) ?? "";
			const parents = verb === "show" && this.parents.get(args.at(-1) ?? "");
			if (parents) return parents;
			if (verb === "show") return this.heads.get(`parent:${repo}`) ?? sha;
			if (verb === "write-tree") return goodTree;
			if (verb === "restore") source(dir);
			if (verb === "tag") this.tags.set(`refs/tags/${third}`, args[3] ?? "");
			if (verb === "ls-remote") {
				return args
					.slice(2)
					.flatMap((pattern) => {
						const tag = this.tags.get(pattern.replace(/\^\{\}$/, ""));
						return tag ? [`${tag}\t${pattern}`] : [];
					})
					.join("\n");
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
				if (
					next === "--name-only" &&
					args.includes("--") &&
					repo === website &&
					this.fault !== "superseded"
				) {
					const [from = "", to = ""] = args.slice(2, 4);
					return (this.pins.get(from) ?? sha) === (this.pins.get(to) ?? sha)
						? ""
						: "rolebook-source.json";
				}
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
			if (repo === website && ["check:examples", "test:e2e", "test:release"].includes(next)) {
				const target = options.env?.BASE_URL ?? "local";
				const step = `${next} ${target}`;
				this.calls.push(step);
				if (this.fault === step) throw new Error(`Rejected website check ${step}`);
			}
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
const cmdErr = (extra: Record<string, unknown>) => Object.assign(new Error("cmd failed"), extra);
let host: Rehearsal;
beforeEach(() => {
	host = new Rehearsal();
	log = quiet();
	Object.assign(system, {
		home: () => host.home,
		execFileSync: host.execute,
		fetch: async (url: string) => host.response(url),
		now: () => host.time,
		pause: (ms: number) => {
			host.time += ms;
		},
		delay: async (ms: number) => {
			host.time += ["pending", "wait", "html"].includes(host.fault) ? 8_100_000 : ms;
			if (host.time > host.limit) throw new Error("Unexpected retry");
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
		checkChangesets: async () => {},
	});
});
afterEach(() => {
	log.mockRestore();
	// GitHub refuses this endpoint for the private website repository.
	expect(
		host.calls.filter((c) => c.includes("/rules/") && !c.includes(`repos/${core}/rules/`)),
	).toEqual([]);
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
	expect(host.calls).toContain(`gh api repos/${core}/commits/${followup}/pulls -X GET`);
	expect(host.calls).toContain(`git checkout --quiet --detach ${followup}`);
	expect(read<{ record: string }>(baseline()).record).toBe(followup);
	expect(host.releases).toHaveLength(1);
	expect(host.releases[0]?.body).toContain(`/blob/${merged}/CHANGELOG.md`);
	expect(host.releases[0]?.body).not.toContain(followup);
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
	expect(host.calls.at(-1)).toBe(
		`gh release create ${waveTag} -R ${core} --verify-tag --title Rolebook npm packages 2026-01-10 --notes-file - --latest`,
	);
	expect(host.releases[0]?.body).toContain("Add a thing.");
	expect(host.releases[0]?.body).toContain(`/actions/runs/10)`);
	expect(existsSync(join(host.state, "github-release.json"))).toBe(false);
});

test("the staged release record passes the changeset check before anything is dispatched", async () => {
	const seen: unknown[] = [];
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		const filter = args.find((arg) => arg.startsWith("--diff-filter="));
		if (tool === "git" && args[0] === "diff" && filter !== undefined) {
			expect(args.slice(0, 5)).toEqual(["diff", "--cached", "--name-only", "--no-renames", "-z"]);
			return filter === "--diff-filter=D" ? ".changeset/core-minor.md\0" : "package.json\0";
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	planner.checkChangesets = async (options) => {
		// The record is written and not yet restored.
		expect(host.calls).toContain("bun .github/scripts/check-manifest-lock.ts");
		expect(host.calls.some((c) => c.startsWith("git restore"))).toBe(false);
		seen.push({ ...options, repoRoot: basename(options.repoRoot) });
		throw new Error("changeset check failed");
	};
	await expect(main(["publish", sha])).rejects.toThrow("changeset check failed");
	expect(seen).toEqual([
		{
			repoRoot: "rolebook",
			baseSha: sha,
			changedFiles: ["package.json", "CHANGELOG.md"],
			addedOrModifiedChangesets: ["package.json"],
			deletedChangesets: [".changeset/core-minor.md"],
		},
	]);
	expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	expect(existsSync(host.state)).toBe(false);
});

test("release content that the staged record breaks stops before anything is dispatched", async () => {
	const orig = host.execute;
	const versions: string[] = [];
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "bun" && args[0] === "scripts/docs/release-content.ts") {
			// It reads the inventory with the new version, before the restore.
			const { packages } = read<{ packages: { latestPublished: string }[] }>(
				join(options.cwd ?? "", inventoryPath),
			);
			versions.push(packages[0]?.latestPublished ?? "");
			throw new Error("release content failed");
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(main(["publish", sha])).rejects.toThrow("release content failed");
	expect(versions).toEqual([version]);
	expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	expect(existsSync(host.state)).toBe(false);
});

test("a failed GitHub Release resumes from its checkpoint after every main branch moves", async () => {
	const checkpoint = join(host.state, "github-release.json");
	host.fault = "release";
	await expect(main(["publish", sha])).rejects.toThrow(`run resume ${sha}`);
	// The site is already live, so its audit baseline does not wait for GitHub.
	const verified = read<{ record: string }>(baseline());
	expect(verified.record).toBe(merged);
	expect(read<Record<string, string>>(checkpoint)).toEqual({
		tag: waveTag,
		title: "Rolebook npm packages 2026-01-10",
		body: expect.stringContaining("Add a thing."),
		sha,
		releaseRecord: merged,
		runUrl: `https://github.com/${core}/actions/runs/10`,
	});
	await expect(main(["resume", sha])).rejects.toThrow(`run resume ${sha}`);
	expect(existsSync(checkpoint)).toBe(true);

	// A newer promotion would fail onMain, and runtime drift would fail the full resume.
	host.fault = "superseded";
	for (const repo of [core, skills, website]) host.heads.set(repo, "d".repeat(40));
	await expect(main(["resume", sha, "11"])).rejects.toThrow(/original run ID/);
	host.calls.length = 0;
	await main(["resume", sha, "10"]);
	expect(host.releases).toHaveLength(1);
	expect(existsSync(checkpoint)).toBe(false);
	expect(read<{ record: string }>(baseline())).toEqual(verified);
	expect(host.calls.filter((c) => /commits\/main|\/runs\/|^gh pr |^bun /.test(c))).toEqual([]);
});

test("an edited or foreign checkpoint is refused before GitHub is contacted", async () => {
	host.fault = "release";
	await expect(main(["publish", sha])).rejects.toThrow();
	host.fault = "";
	const checkpoint = join(host.state, "github-release.json");
	const saved = read<Record<string, string>>(checkpoint);
	host.calls.length = 0;
	for (const delta of [{ sha: merged }, { tag: "v1.0.0" }, { title: "" }, { body: "" }]) {
		put(host.state, "github-release.json", { ...saved, ...delta });
		await expect(main(["resume", sha])).rejects.toThrow(/Invalid saved release/);
	}
	expect(host.calls.some((c) => c.includes("release"))).toBe(false);
});

test("a prerelease or unreadable changeset stops before dispatch", async () => {
	const load = planner.loadReleasePlan;
	planner.loadReleasePlan = (async () => ({
		staging: join(host.home, "staging"),
		document: { ...plan, releases: [{ ...plan.releases[0], newVersion: "1.1.0-rc.1" }] },
	})) as unknown as typeof load;
	await expect(main(["publish", sha])).rejects.toThrow(/Prerelease/);
	planner.loadReleasePlan = load;
	planner.prepareRelease = (async (_dir: string, out: string) => {
		host.release(out);
		return { ...plan, releases: [{ ...plan.releases[0], changesetIds: ["unknown"] }] };
	}) as unknown as typeof planner.prepareRelease;
	await expect(main(["publish", sha])).rejects.toThrow(/Unexpected changeset format/);
	expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
});
test("plan reads only, and docs promotion skips publication", async () => {
	await main(["plan"]);
	expect(host.calls.every((c) => c.startsWith("git rev-parse"))).toBe(true);
	host.docs = true;
	await main(["docs", sha]);
	expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	expect(host.calls.some((c) => c.includes("release create") || c.includes("/releases"))).toBe(
		false,
	);
	expect(existsSync(join(host.state, "github-release.json"))).toBe(false);
	expect(read<{ record: string }>(baseline()).record).toBe(sha);
	expect(host.pulls.size).toBe(0);
	await expect(main(["resume", sha, "10"])).rejects.toThrow(/no workflow/);
});
test("each build is tested before it is replaced and production is tested after deployment", async () => {
	host.docs = true;
	const previous = process.env.BASE_URL;
	try {
		process.env.BASE_URL = "https://example.invalid";
		await main(["docs", sha]);
	} finally {
		if (previous === undefined) delete process.env.BASE_URL;
		else process.env.BASE_URL = previous;
	}
	expect(
		host.calls.filter((c) =>
			/^(bun run build$|check:examples |test:e2e |test:release |bun scripts\/check-discovery)/.test(
				c,
			),
		),
	).toEqual([
		"bun run build",
		"check:examples local",
		"test:e2e local",
		"bun run build",
		"test:release local",
		"bun scripts/check-discovery.ts --live",
		"test:release https://rolebook.dev",
	]);
});

for (const step of [
	"check:examples local",
	"test:e2e local",
	"test:release local",
	"test:release https://rolebook.dev",
]) {
	test(`a failure in ${step} prevents successful promotion`, async () => {
		host.fault = step;
		await expect(main(["publish", sha])).rejects.toThrow(`Rejected website check ${step}`);
		expect(host.pulls.has(website)).toBe(step.includes("https://"));
		expect(() => read(baseline())).toThrow();
	});
}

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
	const submit = () => propose(dir, direct, sha, "release/test", "Record", "Guide");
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
		await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
			error,
		);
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
const outside = "7".repeat(40);
const siteMerge1 = "1".repeat(40);
const siteMerge2 = "2".repeat(40);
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
// A merged pin PR for `record`, proposed from `base`.
function pinPull(record: string, base: string, mergeCommit: string) {
	host.pins.set(mergeCommit, record);
	return {
		...recordPull,
		url: `https://github.com/${website}/pull/3`,
		baseRefOid: base,
		headRefName: `release/docs-${record}`,
		mergeCommit: { oid: mergeCommit },
		title: `Promote Rolebook documentation ${record.slice(0, 12)}`,
		body: `Pin the [documentation](https://rolebook.dev/docs) and generated agent guides to ${record}. Verified both navigation configurations, links, Markdown and LLM output.`,
	};
}
type Candidate = {
	siteBase?: string;
	siteRecord?: string;
	siteMerge?: string;
	skillsBase?: string;
};
const candidate = () => read<Candidate>(join(host.state, "candidate.json"));
function edit(state: Candidate) {
	put(host.state, "candidate.json", { ...candidate(), ...state });
}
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
	host.merges.set(website, siteMerge1);
	host.checks = 1;
}
// The skills v1.1.0 promotion of this candidate merged and was saved and tagged.
function skillsDone() {
	host.plugins.set(mergedSkills, version);
	host.heads.set(skills, mergedSkills);
	host.tags.set(`refs/tags/v${version}`, mergedSkills);
}
async function resume() {
	host.time = 0;
	host.deploys = 0;
	await main(["resume", sha]);
}
const created = (repo: string) => host.calls.some((c) => c.startsWith(`gh pr create -R ${repo}`));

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
	expect(candidate()).toMatchObject({
		siteBase: movedSite,
		siteRecord: merged,
		siteMerge: siteMerge1,
	});
	expect(read<{ record: string; deploy: string }>(baseline())).toMatchObject({
		record: merged,
		deploy: siteMerge1,
	});
});

test("resume refuses a website main that left the release base or changed the pin", async () => {
	recorded();
	host.heads.set(website, movedSite);
	host.unrelated.add(movedSite);
	await expect(resume()).rejects.toThrow(/no longer descends/);
	host.unrelated.clear();
	host.pins.set(movedSite, outside);
	await expect(resume()).rejects.toThrow(/pin changed/);
	expect(created(website)).toBe(false);
	expect(candidate().siteBase).toBeUndefined();
	expect(host.calls.some((c) => c.startsWith("git push origin") && c.includes("docs-"))).toBe(
		false,
	);
});

test("ancestry and pin checks start from the candidate's website commit, not a stale saved base", async () => {
	// A base saved for this record before an interruption, no longer on website main.
	recorded({ siteBase: laterSite, siteRecord: merged });
	host.unrelated.add(laterSite);
	host.heads.set(website, movedSite);
	await resume();
	expect(host.calls).toContain(`git merge-base --is-ancestor ${sha} ${movedSite}`);
	expect(host.calls).toContain(`git diff --name-only ${sha} ${movedSite} -- rolebook-source.json`);
	expect(host.pulls.get(website)?.baseRefOid).toBe(movedSite);
	expect(candidate().siteBase).toBe(movedSite);
});

test("a pushed pin branch without a PR keeps its base until the branch is deleted", async () => {
	recorded();
	// A crash between pushing the pin branch and opening its PR.
	host.tags.set(`refs/heads/release/docs-${merged}`, tip);
	host.heads.set(website, movedSite);
	await expect(resume()).rejects.toThrow(/rolebook-website main moved/);
	expect(candidate().siteBase).toBeUndefined();
	expect(created(website)).toBe(false);
	host.tags.delete(`refs/heads/release/docs-${merged}`);
	await resume();
	expect(host.pulls.get(website)?.baseRefOid).toBe(movedSite);
});

test("a base saved for one record is never applied to another record's pin branch", async () => {
	recorded({ siteBase: laterSite, siteRecord: merged });
	skillsDone();
	edit({ skillsBase: mergedSkills });
	host.heads.set(core, followup);
	host.tags.set(`refs/heads/release/docs-${followup}`, tip);
	await expect(resume()).rejects.toThrow(/exists, but its website base was not saved/);
	expect(created(website)).toBe(false);
	expect(candidate()).toMatchObject({ siteBase: laterSite, siteRecord: merged });
});

test("a pin PR keeps its base through review, and a hand merge on a moved main refuses", async () => {
	recorded();
	host.heads.set(website, movedSite);
	// Crash after saving the base and before proposing.
	host.fault = "navigation";
	await expect(resume()).rejects.toThrow(/Navigation flags/);
	expect(candidate().siteBase).toBe(movedSite);
	expect(created(website)).toBe(false);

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

	// A hand merge onto the moved main brings in other content.
	const hand = "3".repeat(40);
	host.trees.set(hand, otherTree);
	host.pulls.set(website, {
		...host.pulls.get(website),
		state: "MERGED",
		mergeCommit: { oid: hand },
	});
	host.heads.set(website, hand);
	await expect(resume()).rejects.toThrow(/Unexpected merged content/);
	expect(candidate().siteMerge).toBeUndefined();
});

test("close a stranded pin PR and land a source commit to promote on the current website main", async () => {
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.fault = "wait";
	await expect(resume()).rejects.toThrow(/still pending/);
	expect(host.pulls.get(website)).toMatchObject({ baseRefOid: sha, state: "OPEN" });
	host.fault = "";
	host.heads.set(website, movedSite);
	host.pulls.set(website, { ...host.pulls.get(website), state: "CLOSED" });
	await expect(resume()).rejects.toThrow(/Review required/);

	// A reviewed documentation commit gives a new record and pin branch.
	host.heads.set(core, followup);
	host.merges.set(website, siteMerge2);
	await resume();
	expect(host.pulls.get(website)).toMatchObject({
		headRefName: `release/docs-${followup}`,
		baseRefOid: movedSite,
		state: "MERGED",
	});
	expect(candidate()).toMatchObject({
		siteBase: movedSite,
		siteRecord: followup,
		siteMerge: siteMerge2,
	});
	expect(read<{ record: string; deploy: string }>(baseline())).toMatchObject({
		record: followup,
		deploy: siteMerge2,
	});
});

test("after its own pin merge, a newer record proposes from that merge", async () => {
	recorded();
	// The pin PR for the record merges, then the live audit fails.
	host.fault = "html";
	await expect(resume()).rejects.toThrow(/Unexpected guide/);
	expect(candidate()).toMatchObject({ siteBase: sha, siteRecord: merged, siteMerge: siteMerge1 });

	// A documentation fix lands on source main.
	host.fault = "";
	host.heads.set(core, followup);
	host.merges.set(website, siteMerge2);
	await resume();
	expect(host.pulls.get(website)).toMatchObject({
		headRefName: `release/docs-${followup}`,
		baseRefOid: siteMerge1,
		state: "MERGED",
	});
	expect(candidate()).toMatchObject({
		siteBase: siteMerge1,
		siteRecord: followup,
		siteMerge: siteMerge2,
	});
	expect(read<{ record: string; deploy: string }>(baseline())).toMatchObject({
		record: followup,
		deploy: siteMerge2,
	});
});

test("after its own pin merge, an outside pin change still refuses", async () => {
	recorded({ siteBase: sha, siteRecord: merged, siteMerge: siteMerge1, skillsBase: mergedSkills });
	skillsDone();
	host.pins.set(siteMerge1, merged);
	host.pins.set(outside, "5".repeat(40));
	host.heads.set(website, outside);
	host.heads.set(core, followup);
	await expect(resume()).rejects.toThrow(`The website pin changed after ${siteMerge1}`);
	expect(created(website)).toBe(false);
});

test("an unsaved pin merge is saved on replay, and refuses for a newer record until set", async () => {
	// Interrupted between the pin merge and saving it.
	recorded({ siteBase: sha, siteRecord: merged, skillsBase: mergedSkills });
	skillsDone();
	host.pulls.set(website, pinPull(merged, sha, siteMerge1));
	host.heads.set(website, siteMerge1);
	host.heads.set(core, followup);
	await expect(resume()).rejects.toThrow(/record its merge as siteMerge/);
	expect(created(website)).toBe(false);

	// The operator verifies the merged pin PR and records its merge.
	edit({ siteMerge: siteMerge1 });
	host.merges.set(website, siteMerge2);
	await resume();
	expect(host.pulls.get(website)).toMatchObject({
		headRefName: `release/docs-${followup}`,
		baseRefOid: siteMerge1,
	});
	expect(candidate().siteMerge).toBe(siteMerge2);
});

test("an unsaved pin merge for the current record is replayed and saved", async () => {
	recorded({ siteBase: sha, siteRecord: merged });
	host.pulls.set(website, pinPull(merged, sha, siteMerge1));
	host.heads.set(website, siteMerge1);
	await resume();
	expect(created(website)).toBe(false);
	expect(candidate().siteMerge).toBe(siteMerge1);
});

test("state without a saved website base reuses a merged pin PR on the original base", async () => {
	recorded();
	host.pulls.set(website, pinPull(merged, sha, merged));
	host.pins.set(movedSite, merged);
	host.heads.set(website, movedSite);
	await resume();
	expect(created(website)).toBe(false);
	expect(candidate()).toMatchObject({ siteMerge: merged });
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

test("a skills merge is saved before tagging, so a failure there keeps it", async () => {
	recorded();
	host.tags.set(`refs/tags/v${version}`, "4".repeat(40));
	await expect(resume()).rejects.toThrow(`Conflicting tag v${version}`);
	expect(host.pulls.get(skills)?.state).toBe("MERGED");
	expect(candidate().skillsBase).toBe(mergedSkills);
	expect(candidate().siteBase).toBeUndefined();
});

test("a saved skills merge is tagged with its own version before the next one", async () => {
	// Interrupted after saving the v1.1.0 merge and before tagging it.
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.tags.delete(`refs/tags/v${version}`);
	host.heads.set(core, followup);
	host.bundleVersion = "1.2.0";
	host.merges.set(skills, nextSkills);
	await resume();
	expect(host.tags.get(`refs/tags/v${version}`)).toBe(mergedSkills);
	expect(host.tags.get("refs/tags/v1.2.0")).toBe(nextSkills);
	expect(host.calls.indexOf(`git push origin refs/tags/v${version}`)).toBeLessThan(
		host.calls.findIndex((c) => c.startsWith(`gh pr create -R ${skills}`)),
	);

	// The version tag on another commit, even with the same tree, refuses.
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.tags.set(`refs/tags/v${version}`, "4".repeat(40));
	host.pulls.delete(skills);
	host.older = [];
	await expect(resume()).rejects.toThrow(`Conflicting tag v${version}`);
	expect(host.pulls.has(skills)).toBe(false);
});

test("a skills promotion refuses skills main other than the saved base or its own merge", async () => {
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.heads.set(skills, "5".repeat(40));
	host.heads.set(core, followup);
	host.bundleVersion = "1.2.0";
	await expect(resume()).rejects.toThrow(
		`rolebook-authz/rolebook-skills main moved from the saved skills base ${mergedSkills}`,
	);
	expect(host.pulls.has(skills)).toBe(false);
	expect(candidate().skillsBase).toBe(mergedSkills);
});

test("saved bases must be commit SHAs", async () => {
	for (const field of ["siteBase", "siteRecord", "siteMerge", "skillsBase"]) {
		recorded({ [field]: "main" });
		host.calls.length = 0;
		await expect(resume()).rejects.toThrow("Invalid saved commit in");
		expect(host.calls.some((c) => c.includes("release-check"))).toBe(false);
	}
});

test("an unsaved skills merge refuses a newer version until the operator records it", async () => {
	recorded();
	host.pulls.set(skills, {
		...recordPull,
		url: `https://github.com/${skills}/pull/4`,
		headRefName: `release/v${version}`,
		mergeCommit: { oid: mergedSkills },
		title: `Release Rolebook skills v${version}`,
		body: `Verified the [agent skills](https://rolebook.dev/docs/agents/skills) against the published npm packages. Source ${merged}.`,
	});
	skillsDone();
	host.heads.set(core, followup);
	host.bundleVersion = "1.2.0";
	host.merges.set(skills, nextSkills);
	// Interrupted between the merge and saving it, or an older candidate file.
	await expect(resume()).rejects.toThrow(/main moved from the saved skills base/);
	expect(host.pulls.get(skills)?.headRefName).toBe(`release/v${version}`);
	expect(candidate().skillsBase).toBeUndefined();

	// The operator verifies the merged PR and records its merge as skillsBase.
	edit({ skillsBase: mergedSkills });
	await resume();
	expect(host.pulls.get(skills)).toMatchObject({
		headRefName: "release/v1.2.0",
		baseRefOid: mergedSkills,
	});
	expect(candidate().skillsBase).toBe(nextSkills);
});

test("an unsaved skills merge for the current version is reused and saved", async () => {
	recorded();
	host.pulls.set(skills, {
		...recordPull,
		url: `https://github.com/${skills}/pull/4`,
		headRefName: `release/v${version}`,
		mergeCommit: { oid: mergedSkills },
		title: `Release Rolebook skills v${version}`,
		body: `Verified the [agent skills](https://rolebook.dev/docs/agents/skills) against the published npm packages. Source ${merged}.`,
	});
	host.heads.set(skills, mergedSkills);
	host.tags.set(`refs/tags/v${version}`, mergedSkills);
	host.fault = "navigation";
	await expect(resume()).rejects.toThrow(/Navigation flags/);
	expect(candidate().skillsBase).toBe(mergedSkills);
});

test("propose rejects an existing promotion on another parent or PR base", async () => {
	const dir = join(host.home, "rolebook");
	const submit = () => propose(dir, direct, sha, "release/test", "Record", "Guide");
	expect(await submit()).toBe(merged);
	host.heads.set(`parent:${core}`, outside);
	await expect(submit()).rejects.toThrow(/Existing promotion differs/);
	host.heads.set(`parent:${core}`, sha);
	host.pulls.set(core, { ...host.pulls.get(core), baseRefOid: outside });
	await expect(submit()).rejects.toThrow(/Promotion PR changed/);
});

test("transient gh read drops (including post-build head and ETIMEDOUT) retry without double mutation", async () => {
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	let dropped = 0;
	let websiteBuilds = 0;
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "bun" && args[1] === "build") websiteBuilds++;
		if (
			tool === "gh" &&
			args[0] === "api" &&
			args[1] === `repos/${core}/commits/main` &&
			websiteBuilds >= 2 &&
			dropped === 0
		) {
			dropped++;
			throw cmdErr({ status: 1, stderr: "error connecting to api.github.com\n" });
		}
		if (
			tool === "gh" &&
			args[0] === "api" &&
			args[1] === `repos/${website}/commits/main` &&
			dropped === 1
		) {
			dropped++;
			throw cmdErr({ code: "ETIMEDOUT", status: null, stderr: "" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await resume();
	expect(dropped).toBe(2);
	expect(host.calls.filter((c) => c.startsWith(`gh pr create -R ${website}`))).toHaveLength(1);
	expect(
		host.calls.filter((c) => c.startsWith(`gh pr merge https://github.com/${website}/`)),
	).toHaveLength(1);
	expect(read<{ record: string; deploy: string }>(baseline())).toMatchObject({
		record: merged,
		deploy: siteMerge1,
	});
	expect(existsSync(`${baseline()}.tmp`)).toBe(false);
});

test("exhausted gh read retries preserve stderr and leave verified.json untouched", async () => {
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	put(dirname(baseline()), "verified.json", {
		record: "old",
		deploy: "old",
		bundle: "old",
		fingerprint: "old",
	});
	let attempts = 0;
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "api" && args[1] === `repos/${website}/commits/main`) {
			attempts++;
			throw cmdErr({ status: 1, stderr: "dial tcp 140.82.121.5:443: i/o timeout" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(resume()).rejects.toThrow(/dial tcp 140\.82\.121\.5:443: i\/o timeout/);
	expect(attempts).toBe(6);
	expect(read<{ record: string }>(baseline()).record).toBe("old");
});

test("binary artifact download retries Buffer stderr and rejects auth errors immediately", () => {
	const dir = host.home;
	let attempts = 0;
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[1]?.endsWith("/zip")) {
			attempts++;
			if (attempts === 1)
				throw cmdErr({
					status: 1,
					stderr: Buffer.from("dial tcp 140.82.121.5:443: i/o timeout"),
				});
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	expect(cacheArtifact(dir, "/runs/10")).toBe(true);
	expect(attempts).toBe(2);

	const authDir = mkdtempSync(join(tmpdir(), "rolebook-auth-"));
	try {
		attempts = 0;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[1]?.endsWith("/zip")) {
				attempts++;
				throw cmdErr({ status: 4, stderr: Buffer.from("gh: authentication required") });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		expect(() => cacheArtifact(authDir, "/runs/10")).toThrow(/authentication required/);
		expect(attempts).toBe(1);
	} finally {
		rmSync(authDir, { recursive: true, force: true });
	}
});

test("read-only git exit 128 retries transient transport errors, cleans partial clone, and fails permanent errors", () => {
	const target = join(host.home, "rolebook");
	let cloneAttempts = 0;
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "git" && args[0] === "clone") {
			expect(options).toMatchObject({ timeout: 180_000, killSignal: "SIGTERM" });
			cloneAttempts++;
			if (cloneAttempts === 1) {
				mkdirSync(target, { recursive: true });
				put(target, "partial", "incomplete");
				throw cmdErr({
					status: 128,
					stderr:
						"fatal: unable to access 'https://github.com/rolebook-authz/rolebook.git/': Could not resolve host: github.com",
				});
			}
			expect(existsSync(target)).toBe(false);
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	expect(clone(host.home, core, sha)).toBe(target);
	expect(cloneAttempts).toBe(2);

	let fetchAttempts = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "git" && args[0] === "fetch") {
			expect(options).toMatchObject({ timeout: 60_000, killSignal: "SIGKILL" });
			fetchAttempts++;
			throw cmdErr({
				status: 128,
				stderr: "fatal: repository 'https://github.com/rolebook-authz/rolebook.git/' not found",
			});
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	host.heads.set(core, merged);
	expect(() => onMain(target, core, sha)).toThrow(/not found/);
	expect(fetchAttempts).toBe(1);
});

test("gh rate limits and mutations never auto-retry", async () => {
	const orig = host.execute;
	let rateAttempts = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "api" && args[1] === `repos/${core}/commits/main`) {
			rateAttempts++;
			throw cmdErr({ status: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	expect(() => unchanged(core, sha)).toThrow(/Wait for GitHub rate limits to reset/);
	expect(rateAttempts).toBe(1);

	let dispatchAttempts = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "workflow") {
			dispatchAttempts++;
			throw cmdErr({ status: 1, stderr: "error connecting to api.github.com" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(main(["publish", sha])).rejects.toThrow(/cmd failed/);
	expect(dispatchAttempts).toBe(1);

	let pushAttempts = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "git" && args[0] === "push") {
			pushAttempts++;
			throw cmdErr({ status: 128, stderr: "fatal: Could not resolve host: github.com" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	expect(() => tag(join(host.home, "rolebook-skills"), skills, "v1", sha)).toThrow(/cmd failed/);
	expect(pushAttempts).toBe(1);
});

test("fetch retries transient 503 and mid-body reset, never redirect or SyntaxError", async () => {
	let attempts = 0;
	system.fetch = (async () => {
		attempts++;
		if (attempts === 1) return new Response("", { status: 503 });
		if (attempts === 2)
			return {
				ok: true,
				status: 200,
				headers: new Headers(),
				text: async () => {
					throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
				},
			} as unknown as Response;
		return new Response("ok", { status: 200 });
	}) as unknown as typeof system.fetch;
	expect(await fetchText("https://rolebook.dev/llms.txt")).toBe("ok");
	expect(attempts).toBe(3);

	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		throw new TypeError("fetch failed: redirect mode is set to error");
	}) as unknown as typeof system.fetch;
	await expect(fetchText("https://rolebook.dev/llms.txt")).rejects.toThrow(/redirect/);
	expect(attempts).toBe(1);

	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		return new Response("not-json", { status: 200 });
	}) as unknown as typeof system.fetch;
	const { fetchJson } = await import("../scripts/release/registry");
	await expect(fetchJson("https://registry.npmjs.org/@rolebook/core/latest")).rejects.toThrow(
		SyntaxError,
	);
	expect(attempts).toBe(1);

	// 429 with numeric Retry-After retries and succeeds.
	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		if (attempts === 1) return new Response("", { status: 429, headers: { "retry-after": "2" } });
		return new Response("ok-num", { status: 200 });
	}) as unknown as typeof system.fetch;
	expect(await fetchText("https://rolebook.dev/llms.txt")).toBe("ok-num");
	expect(attempts).toBe(2);

	// 429 with HTTP-date Retry-After within budget retries and succeeds.
	attempts = 0;
	const retryDate = new Date(host.time + 5000).toUTCString();
	system.fetch = (async () => {
		attempts++;
		if (attempts === 1)
			return new Response("", { status: 429, headers: { "retry-after": retryDate } });
		return new Response("ok-date", { status: 200 });
	}) as unknown as typeof system.fetch;
	expect(await fetchText("https://rolebook.dev/llms.txt")).toBe("ok-date");
	expect(attempts).toBe(2);

	// 429 with missing, invalid, obsolete-format, or excessive Retry-After fails immediately.
	for (const header of [
		null,
		"invalid",
		"-1",
		"2.5",
		"Sunday, 06-Nov-94 08:49:37 GMT",
		"Sun Nov  6 08:49:37 1994",
		"120",
	]) {
		attempts = 0;
		system.fetch = (async () => {
			attempts++;
			const headers = new Headers();
			if (header !== null) headers.set("retry-after", header);
			return new Response("", { status: 429, headers });
		}) as unknown as typeof system.fetch;
		await expect(fetchText("https://rolebook.dev/llms.txt")).rejects.toThrow(/429/);
		expect(attempts).toBe(1);
	}

	// Persistent 429 caps at 5 attempts and floors Retry-After against FETCH_RETRY_DELAYS.
	const origDelay = system.delay;
	try {
		const pastDate = new Date(host.time - 5000).toUTCString();
		for (const [header, expectedDelays] of [
			["0", [1000, 2000, 4000, 8000]],
			["5", [5000, 5000, 5000, 8000]],
			[pastDate, [1000, 2000, 4000, 8000]],
		] as const) {
			attempts = 0;
			const waits: number[] = [];
			system.delay = (async (ms: number) => {
				waits.push(ms);
			}) as typeof system.delay;
			system.fetch = (async () => {
				attempts++;
				if (attempts > 6) throw new Error("unbounded 429 retry");
				return new Response("", { status: 429, headers: { "retry-after": header } });
			}) as unknown as typeof system.fetch;
			let caught: unknown;
			try {
				await fetchText("https://rolebook.dev/llms.txt");
			} catch (error) {
				caught = error;
			}
			expect((caught as { status?: unknown })?.status).toBe(429);
			expect(attempts).toBe(5);
			expect(waits).toEqual([...expectedDelays]);
		}
	} finally {
		system.delay = origDelay;
	}

	// Bun ConnectionClosed retries; outer transient code cannot mask inner TLS cert or redirect errors.
	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		if (attempts === 1) throw Object.assign(new Error("closed"), { code: "ConnectionClosed" });
		return new Response("ok-closed", { status: 200 });
	}) as unknown as typeof system.fetch;
	expect(await fetchText("https://rolebook.dev/llms.txt")).toBe("ok-closed");
	expect(attempts).toBe(2);

	for (const inner of [
		Object.assign(new Error("hostname mismatch"), { code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
		new TypeError("fetch failed: redirect mode is set to error"),
	]) {
		attempts = 0;
		system.fetch = (async () => {
			attempts++;
			throw Object.assign(new Error("socket reset"), { code: "ECONNRESET", cause: inner });
		}) as unknown as typeof system.fetch;
		await expect(fetchText("https://rolebook.dev/llms.txt")).rejects.toThrow(/socket reset/);
		expect(attempts).toBe(1);
	}

	// Deadline clamping: fetchText and readCommand reject expired deadlines and never round up < 1000 ms.
	await expect(fetchText("https://rolebook.dev/llms.txt", { deadline: host.time })).rejects.toThrow(
		/Timed out fetching/,
	);
	expect(() => apiGet(`repos/${core}/commits/main`, { deadline: host.time })).toThrow(
		/Timed out before retrying/,
	);
	let seenTimeout: number | undefined;
	system.execFileSync = ((
		_tool: string,
		_args: string[],
		options: { timeout?: number; killSignal?: NodeJS.Signals | number },
	) => {
		seenTimeout = options?.timeout;
		expect(options?.killSignal).toBe("SIGKILL");
		return JSON.stringify({ sha });
	}) as typeof system.execFileSync;
	expect(
		apiGet<{ sha: string }>(`repos/${core}/commits/main`, { deadline: host.time + 250 }),
	).toEqual({
		sha,
	});
	expect(seenTimeout).toBe(250);

	// Non-retryable 404 fails immediately.
	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		return new Response("", { status: 404 });
	}) as unknown as typeof system.fetch;
	await expect(fetchText("https://rolebook.dev/llms.txt")).rejects.toThrow(/404/);
	expect(attempts).toBe(1);

	// TimeoutError retries and succeeds.
	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		if (attempts === 1) throw new DOMException("timed out", "TimeoutError");
		return new Response("ok-timeout", { status: 200 });
	}) as unknown as typeof system.fetch;
	expect(await fetchText("https://rolebook.dev/llms.txt")).toBe("ok-timeout");
	expect(attempts).toBe(2);

	// Plain non-transient error fails immediately.
	attempts = 0;
	system.fetch = (async () => {
		attempts++;
		throw new Error("unexpected");
	}) as unknown as typeof system.fetch;
	await expect(fetchText("https://rolebook.dev/llms.txt")).rejects.toThrow(/unexpected/);
	expect(attempts).toBe(1);
});

test("initial post-dispatch 404 grace applies only to publish before first GET", async () => {
	const dir = host.home;
	host.release(dir);
	put(dir, "release.zip", host.tar);
	put(dir, "digest", `sha256:${sha256Hex(host.tar)}`);
	const orig = host.execute;
	let runCalls = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10")) {
			runCalls++;
			if (runCalls <= 2) throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
			host.published = true;
			return JSON.stringify(run);
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(
		approvedRun(dir, dir, "10", sha, digest(plan), { allowInitialNotFound: true }),
	).resolves.toMatchObject({ date: "2026-01-10" });
	expect(runCalls).toBe(3);

	// Disabled on resume.
	runCalls = 0;
	await expect(approvedRun(dir, dir, "10", sha, digest(plan))).rejects.toThrow(/HTTP 404/);
	expect(runCalls).toBe(1);

	// Disabled permanently after first successful GET.
	runCalls = 0;
	const postSeenDir = mkdtempSync(join(tmpdir(), "rolebook-post-seen-"));
	try {
		put(postSeenDir, "release.zip", host.tar);
		put(postSeenDir, "digest", `sha256:${sha256Hex(host.tar)}`);
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10")) {
				runCalls++;
				if (runCalls === 1) return JSON.stringify({ ...run, conclusion: null });
				throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(
			approvedRun(postSeenDir, postSeenDir, "10", sha, digest(plan), {
				allowInitialNotFound: true,
			}),
		).rejects.toThrow(/HTTP 404/);
		expect(runCalls).toBe(2);
	} finally {
		rmSync(postSeenDir, { recursive: true, force: true });
	}

	// Never applied to /approvals.
	const approvalsDir = mkdtempSync(join(tmpdir(), "rolebook-approvals-404-"));
	try {
		put(approvalsDir, "release.zip", host.tar);
		put(approvalsDir, "digest", `sha256:${sha256Hex(host.tar)}`);
		let approvalCalls = 0;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10"))
				return JSON.stringify(run);
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/approvals")) {
				approvalCalls++;
				throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(
			approvedRun(approvalsDir, approvalsDir, "10", sha, digest(plan), {
				allowInitialNotFound: true,
			}),
		).rejects.toThrow(/HTTP 404/);
		expect(approvalCalls).toBe(1);
	} finally {
		rmSync(approvalsDir, { recursive: true, force: true });
	}

	// Rejects mismatched run.id even after initial 404.
	const wrongIdDir = mkdtempSync(join(tmpdir(), "rolebook-wrong-id-"));
	try {
		put(wrongIdDir, "release.zip", host.tar);
		put(wrongIdDir, "digest", `sha256:${sha256Hex(host.tar)}`);
		runCalls = 0;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10")) {
				runCalls++;
				if (runCalls === 1) throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
				return JSON.stringify({ ...run, id: 99, conclusion: null });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(
			approvedRun(wrongIdDir, wrongIdDir, "10", sha, digest(plan), {
				allowInitialNotFound: true,
			}),
		).rejects.toThrow(/Expected a successful live npm workflow/);
		expect(runCalls).toBe(2);
	} finally {
		rmSync(wrongIdDir, { recursive: true, force: true });
	}

	// Exhausting the 60s visibility grace window fails with a clear resume hint.
	const timeoutDir = mkdtempSync(join(tmpdir(), "rolebook-404-timeout-"));
	try {
		put(timeoutDir, "release.zip", host.tar);
		put(timeoutDir, "digest", `sha256:${sha256Hex(host.tar)}`);
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10"))
				throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(
			approvedRun(timeoutDir, timeoutDir, "10", sha, digest(plan), {
				allowInitialNotFound: true,
			}),
		).rejects.toThrow(/was not visible within 60s/);
	} finally {
		rmSync(timeoutDir, { recursive: true, force: true });
	}

	// An in-flight timeout that finishes at or after notFoundDeadline after an earlier 404 preserves the 60s hint.
	const inflightTimeoutDir = mkdtempSync(join(tmpdir(), "rolebook-404-inflight-"));
	try {
		put(inflightTimeoutDir, "release.zip", host.tar);
		put(inflightTimeoutDir, "digest", `sha256:${sha256Hex(host.tar)}`);
		let calls = 0;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10")) {
				calls++;
				if (calls === 1) throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
				host.time += 60_000;
				throw cmdErr({ code: "ETIMEDOUT", status: null, stderr: "" });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(
			approvedRun(inflightTimeoutDir, inflightTimeoutDir, "10", sha, digest(plan), {
				allowInitialNotFound: true,
			}),
		).rejects.toThrow(/was not visible within 60s/);
	} finally {
		rmSync(inflightTimeoutDir, { recursive: true, force: true });
	}

	// A non-transient error (e.g. rate limit) arriving at notFoundDeadline after an earlier 404 is not masked.
	const inflightRateLimitDir = mkdtempSync(join(tmpdir(), "rolebook-404-ratelimit-"));
	try {
		put(inflightRateLimitDir, "release.zip", host.tar);
		put(inflightRateLimitDir, "digest", `sha256:${sha256Hex(host.tar)}`);
		let calls = 0;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10")) {
				calls++;
				if (calls === 1) throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
				host.time += 60_000;
				throw cmdErr({ status: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(
			approvedRun(inflightRateLimitDir, inflightRateLimitDir, "10", sha, digest(plan), {
				allowInitialNotFound: true,
			}),
		).rejects.toThrow(/Wait for GitHub rate limits to reset/);
	} finally {
		rmSync(inflightRateLimitDir, { recursive: true, force: true });
	}
});

describe("a dispatched run whose title is not rendered yet", () => {
	const untitled = { ...run, conclusion: null, display_title: "Publish npm packages" };
	const titled = { ...run, conclusion: null };
	/** Answers the reads of the run in order, and the last one from then on. */
	function answer(...reads: (object | "404")[]) {
		const orig = host.execute;
		const seen = { reads: 0, artifacts: 0 };
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[0] === "api" && args[1]?.endsWith("/runs/10")) {
				const read = reads[Math.min(seen.reads++, reads.length - 1)];
				if (read === "404") throw cmdErr({ status: 1, stderr: "gh: Not Found (HTTP 404)" });
				host.published = seen.reads >= reads.length;
				return JSON.stringify(read);
			}
			if (tool === "gh" && args[1]?.endsWith("/artifacts")) seen.artifacts++;
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		return seen;
	}
	const approve = (options?: { allowInitialNotFound: boolean }) =>
		approvedRun(host.home, host.home, "10", sha, digest(plan), options);

	for (const [name, reads] of [
		["the first poll sees no title", [untitled, titled, run]],
		["the run appears after a 404 without a title", ["404", untitled, titled, run]],
	] as const)
		test(`publish keeps polling when ${name}`, async () => {
			const seen = answer(...reads);
			await expect(approve({ allowInitialNotFound: true })).resolves.toMatchObject({
				date: "2026-01-10",
			});
			expect(seen).toEqual({ reads: reads.length, artifacts: 1 });
		});

	test("the archive is not read before the title is verified, and the wait ends after 60 seconds", async () => {
		const seen = answer(untitled);
		await expect(approve({ allowInitialNotFound: true })).rejects.toThrow(
			`Workflow run 10 did not show its title within 60s. Wait briefly and run resume ${sha} 10.`,
		);
		expect(host.time).toBe(60_000);
		expect(seen.artifacts).toBe(0);
	});

	test("a run that becomes visible late still gets the full wait for its title", async () => {
		// Visible after 55 seconds, titled 15 seconds later.
		const late = Array.from({ length: 12 }, () => "404" as const);
		answer(...late, ...Array.from({ length: 5 }, () => untitled), titled, run);
		await expect(approve({ allowInitialNotFound: true })).resolves.toMatchObject({
			date: "2026-01-10",
		});
		expect(host.time).toBeGreaterThan(60_000);
	});

	test("a dry run, another run or a finished run without the live title is refused at once", async () => {
		for (const wrong of [
			{ ...titled, display_title: run.display_title.replace("false", "true") },
			{ ...untitled, head_sha: "b".repeat(40) },
			{ ...untitled, id: 99 },
			{ ...untitled, conclusion: "success" },
		]) {
			host.time = 0;
			const seen = answer(untitled, wrong, run);
			await expect(approve({ allowInitialNotFound: true })).rejects.toThrow(
				/Expected a successful live npm workflow/,
			);
			expect(seen).toEqual({ reads: 2, artifacts: 0 });
		}
		// The title is checked again at the conclusion, after the archive was accepted.
		host.time = 0;
		answer(titled, { ...run, display_title: untitled.display_title });
		await expect(approve()).rejects.toThrow(/Expected a successful live npm workflow/);
	});

	test("resume with a run ID waits for the title before it saves the ID", async () => {
		host.fault = "dispatch";
		await expect(main(["publish", sha])).rejects.toThrow(/outcome unknown/);
		host.fault = "";
		const candidate = () => read<{ run?: string }>(join(host.state, "candidate.json")).run;

		answer(untitled);
		await expect(main(["resume", sha, "10"])).rejects.toThrow(/did not show its title within 60s/);
		answer({ ...untitled, event: "push" });
		await expect(main(["resume", sha, "10"])).rejects.toThrow(/Expected a successful live npm/);
		expect(candidate()).toBeUndefined();

		answer(untitled, untitled, titled, run);
		await main(["resume", sha, "10"]);
		expect(candidate()).toBe("10");
		expect(host.calls.filter((c) => c.startsWith("gh workflow"))).toHaveLength(1);
	});
});

test("propose polls post-merge transient states without merging twice", async () => {
	const dir = join(host.home, "rolebook");
	const orig = host.execute;
	let viewCount = 0;
	let mergeCalls = 0;
	let mergedOnce = false;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
			mergeCalls++;
			mergedOnce = true;
			return "";
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "view" && mergedOnce) {
			viewCount++;
			const pr = host.pulls.get(core);
			if (viewCount === 1)
				return JSON.stringify({
					...pr,
					state: "OPEN",
					mergeStateStatus: "BEHIND",
					baseRefOid: tip,
				});
			if (viewCount === 2) return JSON.stringify({ ...pr, state: "MERGED", mergeCommit: null });
			host.heads.set(core, merged);
			return JSON.stringify({ ...pr, state: "MERGED", mergeCommit: { oid: merged } });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	expect(await propose(dir, direct, sha, "release/test", "Record", "Guide")).toBe(merged);
	expect(mergeCalls).toBe(1);
	expect(viewCount).toBe(3);

	// Ambiguous failures (transport, 502, EOF, GraphQL merge error) confirm via read-only poll without retrying merge.
	for (const stderr of [
		"error connecting to api.github.com",
		'non-200 OK status code: 502 Bad Gateway body: ""',
		'Post "https://api.github.com/graphql": EOF\n',
		"GraphQL: Something went wrong while executing your query on MergePullRequest",
	]) {
		host.pulls.clear();
		host.heads.set(core, sha);
		mergeCalls = 0;
		system.execFileSync = ((
			tool: string,
			args: string[],
			options: Parameters<typeof orig>[2] & { killSignal?: NodeJS.Signals | number },
		) => {
			if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
				expect(options?.killSignal).toBe("SIGKILL");
				mergeCalls++;
				host.heads.set(core, merged);
				host.pulls.set(core, {
					...host.pulls.get(core),
					state: "MERGED",
					mergeCommit: { oid: merged },
				});
				throw cmdErr({ status: 1, stderr });
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		expect(await propose(dir, direct, sha, "release/test", "Record", "Guide")).toBe(merged);
		expect(mergeCalls).toBe(1);
	}

	// Main moving during a retried gh pr checks aborts immediately with zero gh pr merge calls.
	host.pulls.clear();
	host.heads.set(core, sha);
	mergeCalls = 0;
	let checkCalls = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "checks") {
			checkCalls++;
			if (checkCalls === 1) {
				host.heads.set(core, tip);
				throw cmdErr({ status: 1, stderr: "error connecting to api.github.com" });
			}
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") mergeCalls++;
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
		/main moved/,
	);
	expect(checkCalls).toBe(2);
	expect(mergeCalls).toBe(0);

	// Post-merge pr view timing out at mergeDeadline preserves confirmation-timeout error when merge exited 0.
	host.pulls.clear();
	host.heads.set(core, sha);
	mergeCalls = 0;
	let mergeDone = false;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
			mergeCalls++;
			mergeDone = true;
			return "";
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "view" && mergeDone) {
			host.time += 3 * 60 * 1000;
			throw cmdErr({ code: "ETIMEDOUT", status: null, stderr: "" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
		/Merge confirmation timed out/,
	);
	expect(mergeCalls).toBe(1);

	// Post-merge loop exiting when mergeDeadline hits the outer deadline preserves mergeError.
	host.pulls.clear();
	host.heads.set(core, sha);
	mergeCalls = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
			mergeCalls++;
			host.time += 60 * 60 * 1000;
			throw cmdErr({ status: 1, stderr: "dial tcp 140.82.121.5:443: i/o timeout" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
		/dial tcp 140\.82\.121\.5:443: i\/o timeout/,
	);
	expect(mergeCalls).toBe(1);

	// Non-transient gh pr view failure arriving at mergeDeadline after ambiguous merge is not masked.
	host.pulls.clear();
	host.heads.set(core, sha);
	mergeCalls = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
			mergeCalls++;
			throw cmdErr({ status: 1, stderr: "dial tcp 140.82.121.5:443: i/o timeout" });
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "view" && mergeCalls > 0) {
			host.time += 60_000;
			throw cmdErr({ status: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
		/Wait for GitHub rate limits to reset/,
	);
	expect(mergeCalls).toBe(1);

	// Ambiguous transport failure when PR stays OPEN rethrows original error after poll window.
	host.pulls.clear();
	host.heads.set(core, sha);
	mergeCalls = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
			mergeCalls++;
			throw cmdErr({ status: 1, stderr: "dial tcp 140.82.121.5:443: i/o timeout" });
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
		/dial tcp 140\.82\.121\.5:443: i\/o timeout/,
	);
	expect(mergeCalls).toBe(1);

	// Non-transient merge failure fails immediately with zero post-merge polling.
	host.pulls.clear();
	host.heads.set(core, sha);
	let postMergeViews = 0;
	mergeCalls = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[0] === "pr" && args[1] === "merge") {
			mergeCalls++;
			throw cmdErr({ status: 1, stderr: "gh: GraphQL: Pull request is not mergeable" });
		}
		if (tool === "gh" && args[0] === "pr" && args[1] === "view" && mergeCalls > 0) postMergeViews++;
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(propose(dir, direct, sha, "release/test", "Record", "Guide")).rejects.toThrow(
		/not mergeable/,
	);
	expect(mergeCalls).toBe(1);
	expect(postMergeViews).toBe(0);
});

test("promoteSite retries transient stale edge content, fails fast on moved main, and consolidates saved siteRecord", async () => {
	// Stale edge content recovers on second check and writes verified.json atomically.
	const oldFollowup = "6".repeat(40);
	const newMain = "7".repeat(40);
	recorded({
		skillsBase: mergedSkills,
		siteBase: siteMerge1,
		siteRecord: oldFollowup,
		siteMerge: siteMerge1,
	});
	skillsDone();
	host.pins.set(siteMerge1, merged);
	host.heads.set(website, siteMerge1);
	host.heads.set(core, newMain);
	host.merges.set(website, siteMerge2);
	let liveChecks = 0;
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "bun" && args[1] === "verify:release-content") {
			liveChecks++;
			if (liveChecks === 1) throw new Error("stale edge");
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await resume();
	expect(liveChecks).toBe(2);
	expect(host.calls.filter((c) => c.startsWith("gh workflow"))).toHaveLength(0);
	expect(host.calls.filter((c) => c.startsWith(`gh pr create -R ${skills}`))).toHaveLength(0);
	expect(host.pulls.get(website)).toMatchObject({
		headRefName: `release/docs-${newMain}`,
		baseRefOid: siteMerge1,
		state: "MERGED",
	});
	expect(read<{ record: string; deploy: string }>(baseline())).toMatchObject({
		record: newMain,
		deploy: siteMerge2,
	});
	expect(existsSync(`${baseline()}.tmp`)).toBe(false);

	// Moved main after live checks succeeds fails fast without spinning the 10-minute loop.
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.heads.set(core, merged);
	host.heads.set(website, sha);
	host.merges.set(website, siteMerge1);
	let movedAfterLive = 0;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "bun" && args[1] === "verify:release-content") {
			movedAfterLive++;
			host.heads.set(website, movedSite);
		}
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(resume()).rejects.toThrow(/rolebook-website main moved/);
	expect(movedAfterLive).toBe(1);
});

test("promoteSite fails fast on terminal HTTP 429 from audit()", async () => {
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.heads.set(core, merged);
	host.heads.set(website, sha);
	host.merges.set(website, siteMerge1);
	let auditFetchCalls = 0;
	let discoveryCalls = 0;
	const orig = host.execute;
	const origFetch = system.fetch;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "bun" && args[0] === "scripts/check-discovery.ts") discoveryCalls++;
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	system.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).startsWith("https://rolebook.dev/")) {
			auditFetchCalls++;
			return new Response("", { status: 429, headers: { "retry-after": "120" } });
		}
		return origFetch(input, init);
	}) as typeof system.fetch;
	await expect(resume()).rejects.toThrow(/returned 429/);
	expect(discoveryCalls).toBe(1);
	expect(auditFetchCalls).toBeGreaterThanOrEqual(1);
	expect(auditFetchCalls).toBeLessThanOrEqual(7);
});

test("audit preserves terminal 429 precedence over earlier concurrent 404 rejections", async () => {
	const origFetch = system.fetch;
	// Initial 7-fetch batch: /llms.txt fails immediately with 404 while /llm.txt fails later with terminal 429.
	recorded({ skillsBase: mergedSkills });
	skillsDone();
	host.heads.set(core, merged);
	host.heads.set(website, sha);
	host.merges.set(website, siteMerge1);
	let discoveryCalls = 0;
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "bun" && args[0] === "scripts/check-discovery.ts") discoveryCalls++;
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	system.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url === "https://rolebook.dev/llms.txt") return new Response("", { status: 404 });
		if (url === "https://rolebook.dev/llm.txt") {
			await Promise.resolve();
			await Promise.resolve();
			return new Response("", { status: 429, headers: { "retry-after": "120" } });
		}
		return origFetch(input, init);
	}) as typeof system.fetch;
	await expect(resume()).rejects.toThrow(/llm\.txt returned 429/);
	expect(discoveryCalls).toBe(1);

	// Worker 4-batch: initial 7 fetches succeed, then one guide rejects with 404 before another rejects with 429.
	system.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url === "https://rolebook.dev/docs/installation.md")
			return new Response("", { status: 404 });
		if (url === "https://rolebook.dev/docs/agents/skills.md") {
			await Promise.resolve();
			await Promise.resolve();
			return new Response("", { status: 429, headers: { "retry-after": "120" } });
		}
		return origFetch(input, init);
	}) as typeof system.fetch;
	await expect(audit()).rejects.toThrow(/skills\.md returned 429/);

	// Delayed successful Markdown arriving after a sibling's terminal 429 stops before starting the HTML fetch.
	let htmlRequested = false;
	system.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url === "https://rolebook.dev/docs/agents/skills.md")
			return new Response("", { status: 429, headers: { "retry-after": "120" } });
		if (url === "https://rolebook.dev/docs/installation.md") {
			await Promise.resolve();
			await Promise.resolve();
			return origFetch(input, init);
		}
		if (url === "https://rolebook.dev/docs/installation") htmlRequested = true;
		return origFetch(input, init);
	}) as typeof system.fetch;
	await expect(audit()).rejects.toThrow(/skills\.md returned 429/);
	expect(htmlRequested).toBe(false);
});

const recordUrl = `https://github.com/${core}/pull/1`;
const follower = `https://github.com/${core}/pull/2`;
const holdCommand = `gh variable set MERGE_QUEUE_HOLD --body ${pair} -R ${core}`;
const minutes = (count: number) => count * 60_000;
const enqueues = () => host.calls.filter((c) => c.includes("enqueuePullRequest(")).length;
const dequeues = () => host.calls.filter((c) => c.includes("dequeuePullRequest(")).length;
const printed = () => log.mock.calls.map((args) => args.join(" "));
const times = (text: string) => printed().filter((line) => line.includes(text)).length;
function useQueue(value: string | undefined = "all") {
	host.queues.add(core);
	host.holdValue = value;
	host.limit = minutes(600);
}
// A fresh proposal through the queue, after `arrange` changed the host.
async function submitRecord(arrange: () => void = () => undefined) {
	host.pulls.clear();
	host.tags.clear();
	host.heads.clear();
	host.parents.clear();
	Object.assign(host, {
		time: 0,
		calls: [],
		entry: null,
		others: [],
		removals: [],
		armed: false,
		builds: 2,
		queueReads: 0,
		fault: "",
		authorize: true,
		beforeRead: undefined,
		respond: undefined,
		onEnqueue: undefined,
		onDequeue: undefined,
	});
	log.mockClear();
	useQueue();
	arrange();
	return propose(join(host.home, "rolebook"), throughQueue, sha, "release/test", "Record", "Guide");
}
// The record's pull request exists, as an earlier run left it.
function openRecord(delta: Record<string, unknown> = {}) {
	host.pulls.set(core, {
		...recordPull,
		headRefName: "release/test",
		title: "Record",
		body: "Guide",
		state: "OPEN",
		mergeCommit: null,
		...delta,
	});
	host.holdValue = pair;
}
// Changes the host when called, for tables of cases.
const set = (delta: Partial<Rehearsal>) => () => {
	Object.assign(host, delta);
};
const candidateFile = () => join(host.state, "candidate.json");

for (const kind of ["publish", "docs"] as const)
	test(`${kind} refuses an unsafe queue, hold or rule before saving a candidate`, async () => {
		host.docs = kind === "docs";
		useQueue();
		const rule = { ...host.rule };
		const cases: [() => void, RegExp][] = [
			[() => host.others.push(follower), /merge queue to empty: .*pull\/2/],
			[set({ holdValue: "open" }), /Set MERGE_QUEUE_HOLD to all/],
			[set({ holdValue: undefined }), /Set MERGE_QUEUE_HOLD to all/],
			[set({ holdValue: pair }), /Set MERGE_QUEUE_HOLD to all/],
			[set({ rule: { ...rule, merge_method: "SQUASH" } }), /merge method/],
			[set({ rule: { ...rule, grouping_strategy: "HEADGREEN" } }), /grouping strategy/],
			[set({ rule: { ...rule, check_response_timeout_minutes: 121 } }), /check timeout/],
			[set({ rule: { ...rule, check_response_timeout_minutes: undefined } }), /check timeout/],
			[set({ required: ["CI Gate"] }), /required checks are missing: Affected checks/],
			[set({ rulePages: { message: "no" } }), /Unexpected branch rules/],
			[set({ rulePages: [[]] }), /0 merge queue rules and a merge queue/],
			[
				set({ rulePages: [[{ type: "merge_queue" }], [{ type: "merge_queue" }]] }),
				/2 merge queue rules and a merge queue/,
			],
			[() => host.queues.add(skills), /rolebook-skills has a merge queue/],
			[() => host.queues.add(website), /rolebook-website has a merge queue/],
		];
		for (const [arrange, error] of cases) {
			host.queues = new Set([core]);
			Object.assign(host, {
				holdValue: "all",
				others: [],
				rule,
				rulePages: undefined,
				required: ["Affected checks", "CI Gate"],
			});
			arrange();
			await expect(main([kind, sha])).rejects.toThrow(error);
			expect(existsSync(host.state)).toBe(false);
		}
		host.queues = new Set([core]);
		host.rulePages = undefined;
		const orig = host.execute;
		for (const denied of [
			"/rules/branches/main",
			"/actions/variables/",
			"name=rolebook-skills",
			"name=rolebook-website",
		]) {
			system.execFileSync = ((
				tool: string,
				args: string[],
				options: Parameters<typeof orig>[2],
			) => {
				if (args.some((arg) => arg.includes(denied)))
					throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
				return orig(tool, args, options);
			}) as typeof system.execFileSync;
			await expect(main([kind, sha])).rejects.toThrow(/HTTP 403/);
			expect(existsSync(host.state)).toBe(false);
		}
		expect(host.calls.some((c) => c.startsWith("gh workflow"))).toBe(false);
	});

test("only a publish run needs a queue that builds", async () => {
	useQueue();
	host.rule = { ...host.rule, max_entries_to_build: 0 };
	await expect(main(["publish", sha])).rejects.toThrow(/build concurrency is 0/);
	expect(existsSync(host.state)).toBe(false);
	host.docs = true;
	await main(["docs", sha]);
	expect(read<{ mergeMode: string }>(candidateFile()).mergeMode).toBe("queue");
	expect(printed().at(-1)).toBe("Set MERGE_QUEUE_HOLD to open.");
});

test("every start check repeats, and a mode change between them refuses", async () => {
	for (const stage of ["registry", "last"] as const) {
		host.queues.clear();
		let checks = 0;
		const orig = host.execute;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (
				args.some((arg) => arg === "name=rolebook-website") &&
				++checks === (stage === "last" ? 2 : 1)
			) {
				const answer = orig(tool, args, options);
				useQueue();
				return answer;
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(main(["publish", sha])).rejects.toThrow(/changed from direct to queue merges/);
		expect(checks).toBe(stage === "last" ? 2 : 1);
		expect(existsSync(host.state)).toBe(false);
	}
});

test("a contradictory or incomplete answer is read again for a minute, then refused", async () => {
	const { live } = await import("../scripts/release/repositories");
	const target = { repo: core, checks: direct.checks };
	expect(await live(target)).toMatchObject({ mode: "direct" });
	useQueue();
	expect(await live(target)).toMatchObject({ mode: "queue" });
	openRecord();
	host.enqueue();
	host.builds = 1000;
	expect(await live(target, 1)).toMatchObject({ mode: "queue" });

	const cases: [(read: any) => unknown, RegExp][] = [
		[() => null, /repository is missing/],
		[(read) => ({ ...read, nameWithOwner: "other/name" }), /repository is missing/],
		[(read) => ({ ...read, mergeQueue: undefined }), /merge queue is missing/],
		[(read) => ({ ...read, mergeQueue: {} }), /merge queue is missing/],
		[(read) => ({ ...read, mergeQueue: null }), /1 merge queue rules and no merge queue/],
		[(read) => ({ ...read, pullRequest: null }), /pull request is missing/],
	];
	for (const [key, value] of Object.entries({
		isMergeQueueEnabled: false,
		isInMergeQueue: "yes",
		mergeQueueEntry: null,
	}))
		cases.push([
			(read) => ({ ...read, pullRequest: { ...read.pullRequest, [key]: value } }),
			/disagree/,
		]);
	for (const [key, value] of Object.entries({
		autoMergeRequest: undefined,
		timelineItems: {},
		mergeQueueEntry: undefined,
		id: "",
		url: undefined,
		title: null,
		body: null,
		isDraft: undefined,
		reviewDecision: undefined,
		mergeStateStatus: undefined,
		mergeCommit: {},
		headRefOid: sha.slice(0, 12),
	}))
		cases.push([
			(read) => ({ ...read, pullRequest: { ...read.pullRequest, [key]: value } }),
			/incomplete/,
		]);
	for (const event of [
		null,
		{ reason: "manual" },
		{ createdAt: "", reason: "manual" },
		{ createdAt: "soon", reason: "manual" },
		{ createdAt: "1970-01-01T00:00:00Z" },
	])
		cases.push([
			(read) => ({
				...read,
				pullRequest: { ...read.pullRequest, timelineItems: { nodes: [event] } },
			}),
			/incomplete/,
		]);
	// The queue omits the entry the pull request reports, or lists another one for it.
	const listed = (entries: unknown) => (read: any) => ({ ...read, mergeQueue: { entries } });
	const pullRequest = { url: recordUrl };
	for (const entries of [
		{ totalCount: 0, nodes: [] },
		{ totalCount: 1, nodes: [null] },
		{ totalCount: 1, nodes: [{ id: "MQE_1", position: 1, pullRequest: null }] },
		{ totalCount: 1, nodes: [{ id: "MQE_1", position: 1, pullRequest: { url: follower } }] },
		{ totalCount: 1, nodes: [{ id: "MQE_2", position: 1, pullRequest }] },
		{ totalCount: 1, nodes: [{ id: "MQE_1", pullRequest }] },
		// More entries exist, but the first position is always listed.
		{ totalCount: 2, nodes: [{ id: "MQE_2", position: 1, pullRequest: { url: follower } }] },
	])
		cases.push([listed(entries), /merge queue entries disagree/]);
	cases.push([
		(read) => ({
			...listed({ totalCount: 1, nodes: [{ id: "MQE_1", position: 1, pullRequest }] })(read),
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, position: 2 },
			},
		}),
		/merge queue entries disagree/,
	]);
	cases.push([
		(read) => ({
			...listed({ totalCount: 1, nodes: [{ id: "MQE_1", position: 2, pullRequest }] })(read),
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, position: 2 },
			},
		}),
		/merge queue entries disagree/,
	]);
	for (const delta of [
		{ id: undefined },
		{ position: null },
		{ position: 0 },
		{ position: -1 },
		{ enqueuedAt: null },
		{ baseCommit: undefined },
		{ baseCommit: { oid: sha.slice(0, 12) } },
		{ headCommit: undefined },
		{ headCommit: { ...groupCommit(), tree: null } },
		{ headCommit: { ...groupCommit(), tree: { oid: goodTree.slice(0, 12) } } },
		{ headCommit: { ...groupCommit(), parents: null } },
		{ headCommit: { ...groupCommit(), parents: { nodes: [{ oid: sha }, {}] } } },
		{ headCommit: { ...groupCommit(), parents: { nodes: [{ oid: sha }, null] } } },
		{ headCommit: { ...groupCommit(), parents: { nodes: [{ oid: "" }, { oid: tip }] } } },
		{
			headCommit: {
				...groupCommit(),
				parents: { nodes: [{ oid: sha.slice(0, 12) }, { oid: tip }] },
			},
		},
		{ headCommit: { ...groupCommit(), parents: { nodes: [{ oid: "   " }, { oid: tip }] } } },
		{
			headCommit: {
				...groupCommit(),
				parents: { nodes: [{ oid: sha.toUpperCase() }, { oid: tip }] },
			},
		},
		{ enqueuedAt: "" },
		{ state: undefined },
	])
		cases.push([
			(read) => ({
				...read,
				pullRequest: {
					...read.pullRequest,
					mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, ...delta },
				},
			}),
			/incomplete/,
		]);
	for (const [respond, error] of cases) {
		host.respond = respond;
		const from = host.time;
		await expect(live(target, 1)).rejects.toThrow(error);
		expect(host.time - from).toBeGreaterThanOrEqual(minutes(0.9));
		expect(host.time - from).toBeLessThanOrEqual(minutes(1));
	}
	// Fields that GitHub may leave empty are not incomplete.
	host.respond = (read) => ({
		...read,
		pullRequest: {
			...read.pullRequest,
			body: "",
			reviewDecision: null,
			mergeCommit: null,
			mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, baseCommit: null, headCommit: null },
			timelineItems: { nodes: [{ createdAt: "1970-01-01T00:00:00Z", reason: null }] },
		},
	});
	expect(await live(target, 1)).toMatchObject({ mode: "queue" });
	// Only the first five entries are listed. One behind them is not a contradiction, but one missing
	// from a shorter list is.
	const behind =
		(count: number, total: number, position = total, first?: Record<string, unknown>) =>
		(read: any) => ({
			...listed({
				totalCount: total,
				nodes: Array.from({ length: count }, (_, n) =>
					n === 0 && first
						? first
						: {
								id: `MQE_other_${n}`,
								position: n + 1,
								pullRequest: { url: follower },
							},
				),
			})(read),
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, position },
			},
		});
	host.respond = behind(5, 6);
	expect(await live(target, 1)).toMatchObject({ mode: "queue" });
	for (const respond of [
		behind(1, 2),
		behind(1, 6),
		behind(5, 6, 9),
		behind(5, 6, 5),
		behind(5, 6, 6, { id: "MQE_1", position: 1, pullRequest: null }),
	]) {
		host.respond = respond;
		await expect(live(target, 1)).rejects.toThrow(/merge queue entries disagree/);
	}
	// Without the rules, a queue entry on a branch without a queue is still a contradiction.
	host.respond = (read) => ({
		...read,
		mergeQueue: null,
		pullRequest: { ...read.pullRequest, isMergeQueueEnabled: false },
	});
	await expect(live({ repo: core, checks: [] }, 1)).rejects.toThrow(/without a merge queue/);

	// A contradiction that clears within the minute.
	let answers = 0;
	host.respond = (read) => (++answers < 4 ? { ...read, mergeQueue: null } : read);
	expect(await live(target, 1)).toMatchObject({ mode: "queue" });
	expect(answers).toBe(4);
});

test("queue the exact head once and return the merge the queue made", async () => {
	expect(await submitRecord()).toBe(merged);
	expect([enqueues(), dequeues()]).toEqual([1, 0]);
	expect(host.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
	expect(printed()).toEqual([recordUrl, `Head ${tip}\n${holdCommand}`]);
	expect(host.calls).toContain(`git show -s --format=%P ${merged}`);

	// A replay after the branch was deleted and the rule removed needs no live mode and no hold.
	const submitted = host.calls.length;
	log.mockClear();
	host.queues.clear();
	host.holdValue = "open";
	const again = () =>
		propose(join(host.home, "rolebook"), throughQueue, sha, "release/test", "Record", "Guide");
	expect(await again()).toBe(merged);
	expect(printed()).toEqual([recordUrl]);
	// Flags of a merged pull request are not compared either.
	host.respond = (read) => ({
		...read,
		pullRequest: { ...read.pullRequest, isMergeQueueEnabled: true, mergeQueueEntry: undefined },
	});
	expect(await again()).toBe(merged);
	host.respond = undefined;
	const replay = host.calls.slice(submitted);
	expect(replay.some((c) => /\/rules\/|variables|enqueuePull|git push/.test(c))).toBe(false);

	// The base GitHub reports proves nothing here. The parents do.
	host.pulls.set(core, { ...host.pulls.get(core), baseRefOid: outside });
	expect(await again()).toBe(merged);
	for (const parents of [`${outside} ${tip}`, `${tip} ${sha}`, sha, `${sha} ${tip} ${outside}`]) {
		host.parents.set(merged, parents);
		await expect(again()).rejects.toThrow(/Unexpected parents/);
	}
});

test("wait for the hold on `all`, and refuse a hold that does not protect this record", async () => {
	expect(
		await submitRecord(() => {
			host.authorize = false;
			host.beforeRead = (n) => {
				if (n === 4) host.holdValue = pair;
			};
		}),
	).toBe(merged);
	expect(times("MERGE_QUEUE_HOLD is all. Review the record")).toBe(1);
	expect(enqueues()).toBe(1);
	for (const value of ["open", undefined, "ALL", `record:${sha}:${outside}`, `${pair} `]) {
		await expect(
			submitRecord(() => {
				host.authorize = false;
				host.holdValue = value;
			}),
		).rejects.toThrow(/does not protect this promotion/);
		expect(enqueues()).toBe(0);
	}
	await expect(submitRecord(set({ authorize: false }))).rejects.toThrow(
		/Review, checks or the hold still pending/,
	);
	expect(host.time).toBe(minutes(135));
	expect(enqueues()).toBe(0);
});

test("queue only a ready, reviewed record onto an empty queue in the saved mode", async () => {
	const pull = (delta: Record<string, unknown>) => () => {
		host.respond = (read) => ({ ...read, pullRequest: { ...read.pullRequest, ...delta } });
	};
	const refusals: [() => void, RegExp][] = [
		[pull({ isDraft: true }), /review required/],
		[pull({ reviewDecision: "CHANGES_REQUESTED" }), /review required/],
		[pull({ mergeStateStatus: "DIRTY" }), /review required/],
		[pull({ mergeStateStatus: "BEHIND" }), /review required/],
		[pull({ mergeStateStatus: "BLOCKED" }), /still pending/],
		[pull({ reviewDecision: "REVIEW_REQUIRED" }), /still pending/],
		// An approval that no review of this head backs.
		[pull({ reviewDecision: "APPROVED" }), /still pending/],
		[
			pull({ autoMergeRequest: { enabledAt: "today" } }),
			/Auto-merge is enabled at .*and resume\.$/,
		],
		[pull({ title: "Other" }), /PR changed/],
		[pull({ body: "Other" }), /PR changed/],
		[pull({ url: follower }), /PR changed/],
		[pull({ headRefOid: outside }), /PR changed/],
		[pull({ headRefName: "other" }), /PR changed/],
		[pull({ baseRefName: "next" }), /PR changed/],
		[pull({ isCrossRepository: true }), /PR changed/],
		[pull({ repository: { nameWithOwner: skills } }), /PR changed/],
		[pull({ state: "CLOSED" }), /closed without merging/],
		[set({ fault: "checks" }), /required checks missing/],
		[set({ beforeRead: () => host.heads.set(core, outside) }), /main moved from a{40}/],
		[() => host.others.push(follower), /still pending/],
		// The queue lists this pull request, but its own entry is not visible yet.
		[() => host.others.push(recordUrl), /still pending/],
		[set({ beforeRead: () => host.queues.clear() }), /no longer merges in queue mode/],
		[
			() => {
				host.beforeRead = () => {
					host.rule = { ...host.rule, merge_method: "REBASE" };
				};
			},
			/rules changed: the merge method/,
		],
	];
	const { rule } = host;
	for (const [arrange, error] of refusals) {
		host.rule = rule;
		await expect(submitRecord(arrange)).rejects.toThrow(error);
		expect(enqueues()).toBe(0);
	}
	host.rule = rule;
	// The pull request ID is pinned on first sight.
	await expect(
		submitRecord(() => {
			host.authorize = false;
			host.respond = (read, n) => ({
				...read,
				pullRequest: { ...read.pullRequest, id: `PR_${n}` },
			});
		}),
	).rejects.toThrow(/PR changed/);
	// A foreign entry that leaves lets the record through.
	expect(
		await submitRecord(() => {
			host.others.push(follower);
			host.beforeRead = (n) => {
				if (n === 3) host.others = [];
			};
		}),
	).toBe(merged);
	expect(times(`the merge queue also has ${follower}`)).toBe(1);
});

test("every row of a required check has to pass, in both modes", async () => {
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (tool === "gh" && args[1] === "checks")
			return JSON.stringify([
				{ name: "Affected checks", bucket: "pass" },
				{ name: "CI Gate", bucket: "pass" },
				{ name: "CI Gate", bucket: "fail" },
				{ name: "Optional", bucket: "fail" },
			]);
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(submitRecord()).rejects.toThrow(/required checks missing/);
	host.pulls.clear();
	host.queues.clear();
	await expect(
		propose(join(host.home, "rolebook"), direct, sha, "release/test", "Record", "Guide"),
	).rejects.toThrow(/Required checks missing/);
	expect(enqueues()).toBe(0);
	expect(host.calls.some((c) => c.startsWith("gh pr merge"))).toBe(false);
});

const lost = {
	transport: "error connecting to api.github.com",
	server: "gh: Something went wrong while executing your query. Please include `ABC:1`.",
	merge: "GraphQL: Something went wrong while executing your query on MergePullRequest",
	// How `gh api graphql` reports an empty or cut off response.
	cut: "unexpected end of JSON input",
};
test("an unclear submission is settled by reading, never by a second one", async () => {
	const failures: (() => unknown)[] = [
		...Object.values(lost).map((stderr) => () => {
			throw cmdErr({ status: 1, stderr });
		}),
		() => {
			throw cmdErr({ code: "ETIMEDOUT", status: null, stderr: "" });
		},
		() => "",
		() => "{",
		() => ({ data: { enqueuePullRequest: { mergeQueueEntry: null } } }),
		// Without an ID, nothing shows which entry this call created.
		() => ({ data: { enqueuePullRequest: { mergeQueueEntry: { enqueuedAt: host.now() } } } }),
	];
	for (const fail of failures) {
		// It was queued.
		expect(
			await submitRecord(() => {
				host.onEnqueue = () => {
					host.enqueue();
					return fail();
				};
			}),
		).toBe(merged);
		expect(enqueues()).toBe(1);
		// It already merged.
		expect(
			await submitRecord(() => {
				host.onEnqueue = () => {
					host.enqueue();
					host.land();
					return fail();
				};
			}),
		).toBe(merged);
		expect(enqueues()).toBe(1);
		// Neither shows up within a minute.
		await expect(submitRecord(set({ onEnqueue: fail }))).rejects.toThrow(
			`Queue outcome unknown for ${recordUrl}. It may still merge. Keep the hold.`,
		);
		expect(enqueues()).toBe(1);
		expect(host.time).toBe(minutes(1));
		expect(host.queueReads).toBeGreaterThan(2);
	}
	// A definite refusal is reported as is.
	await expect(
		submitRecord(() => {
			host.onEnqueue = () => {
				throw cmdErr({ status: 1, stderr: "gh: Pull request is not mergeable" });
			};
		}),
	).rejects.toThrow(/gh: Pull request is not mergeable/);
	expect(host.time).toBe(0);
});

test("a missing entry alone proves nothing, and neither does an old or `merged` removal", async () => {
	const gone = (after: () => void) => () => {
		host.builds = 1000;
		host.removals = [{ createdAt: "1969-12-31T23:00:00Z", reason: "manual" }];
		host.beforeRead = (n) => {
			if (n === 3) after();
		};
	};
	// The removal before this submission is still the last one.
	await expect(submitRecord(gone(set({ entry: null })))).rejects.toThrow(/Queue outcome unknown/);
	// An older removal that GitHub shows only after the submission is not about this entry.
	await expect(
		submitRecord(() => {
			host.time = minutes(5);
			host.removals = [{ createdAt: "1970-01-01T00:04:00Z", reason: "failed_checks" }];
			host.respond = (read, n) =>
				n === 1
					? { ...read, pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } } }
					: read;
			host.onEnqueue = () => ({
				data: {
					enqueuePullRequest: { mergeQueueEntry: { id: "MQE_1", enqueuedAt: host.now() } },
				},
			});
		}),
	).rejects.toThrow(/Queue outcome unknown/);
	// GitHub records the removal first and the merge a moment later.
	await expect(submitRecord(gone(() => host.leave("merged")))).rejects.toThrow(
		/Queue outcome unknown/,
	);
	const late = (n: number) => (step: number) => {
		if (step === 3) host.leave("merged");
		if (step === n) {
			host.enqueue();
			host.land();
		}
	};
	expect(
		await submitRecord(() => {
			host.builds = 1000;
			host.beforeRead = late(6);
		}),
	).toBe(merged);
	// `MERGED` can also appear before its commit.
	expect(
		await submitRecord(() => {
			host.respond = (read, n) =>
				read.pullRequest.state === "MERGED" && n < 8
					? { ...read, pullRequest: { ...read.pullRequest, mergeCommit: null } }
					: read;
		}),
	).toBe(merged);
	for (const [reason, text] of [
		["failed_checks", "failed_checks"],
		["merge_conflict", "merge_conflict"],
		[null, "no reason given"],
		["", "no reason given"],
	] as const)
		await expect(submitRecord(gone(() => host.leave(reason)))).rejects.toThrow(
			`The merge queue removed ${recordUrl} (${text}). Keep the hold`,
		);
	expect(dequeues()).toBe(0);
	await expect(
		submitRecord(
			gone(() => {
				host.entry = null;
				host.pulls.set(core, { ...host.pulls.get(core), state: "CLOSED" });
			}),
		),
	).rejects.toThrow(/closed without merging/);
	// A read that fails while the outcome is unclear is not an answer either.
	expect(
		await submitRecord(() => {
			host.respond = (read, n) => {
				if (n === 2) throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
				return n === 3 ? null : read;
			};
		}),
	).toBe(merged);
});

test("only the entry this run created skips adoption", async () => {
	const review = { reviewDecision: "CHANGES_REQUESTED" };
	const replace = (delta: Record<string, unknown>) => () => {
		host.onEnqueue = () => {
			const { id, enqueuedAt } = host.enqueue();
			// Someone removed it and queued it again before the first read.
			host.leave("manual");
			host.enqueue("someone", "MQE_2");
			host.pulls.set(core, { ...host.pulls.get(core), ...delta });
			return { data: { enqueuePullRequest: { mergeQueueEntry: { id, enqueuedAt } } } };
		};
	};
	await expect(submitRecord(replace(review))).rejects.toThrow(/Cannot adopt.*review required/);
	expect([enqueues(), dequeues()]).toEqual([1, 0]);
	expect(await submitRecord(replace({}))).toBe(merged);
	expect(times("queued by someone")).toBe(1);

	// After an unclear answer, the entry can be anyone's.
	const unclear = (delta: Record<string, unknown>) => () => {
		host.onEnqueue = () => {
			host.enqueue("someone");
			host.pulls.set(core, { ...host.pulls.get(core), ...delta });
			throw cmdErr({ status: 1, stderr: lost.server });
		};
	};
	await expect(submitRecord(unclear(review))).rejects.toThrow(/Cannot adopt.*review required/);
	expect([enqueues(), dequeues()]).toEqual([1, 0]);
	expect(await submitRecord(unclear({}))).toBe(merged);
	expect(times("queued by someone")).toBe(1);

	// A partially valid enqueue response retains id against removal and enqueuedAt against stale
	// removal independently, while still forcing adoption when queued.
	await expect(
		submitRecord(() => {
			host.onEnqueue = () => ({
				data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_partial", enqueuedAt: null } } },
			});
			host.respond = (read, n) =>
				n >= 2
					? {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [{ id: "MQE_partial", position: 1, pullRequest: null }],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: {
									nodes: [
										{ createdAt: new Date(host.time + 1000).toISOString(), reason: "manual" },
									],
								},
							},
						}
					: read;
		}),
	).rejects.toThrow(/Queue outcome unknown/);
	expect(enqueues()).toBe(1);
	expect(host.time).toBeGreaterThanOrEqual(minutes(0.9));

	await expect(
		submitRecord(() => {
			host.onEnqueue = () => {
				host.enqueue("someone", "MQE_partial");
				host.pulls.set(core, { ...host.pulls.get(core), ...review });
				return {
					data: {
						enqueuePullRequest: { mergeQueueEntry: { id: "MQE_partial", enqueuedAt: null } },
					},
				};
			};
		}),
	).rejects.toThrow(/Cannot adopt.*review required/);
	expect([enqueues(), dequeues()]).toEqual([1, 0]);

	await expect(
		submitRecord(() => {
			host.time = minutes(5);
			host.removals = [{ createdAt: "1970-01-01T00:04:00Z", reason: "failed_checks" }];
			host.respond = (read, n) =>
				n === 1
					? { ...read, pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } } }
					: read;
			host.onEnqueue = () => ({
				data: { enqueuePullRequest: { mergeQueueEntry: { id: null, enqueuedAt: host.now() } } },
			});
		}),
	).rejects.toThrow(/Queue outcome unknown/);

	// The entry whose ID GitHub returned is this run's own.
	expect(await submitRecord()).toBe(merged);
	expect(times("queued by")).toBe(0);
});

test("a fresh read has to show the same, unarmed pull request before its outcome counts", async () => {
	for (const delta of [{ title: "Other" }, { body: "Other" }])
		await expect(
			submitRecord(() => {
				host.onEnqueue = () => {
					host.enqueue();
					host.land();
					host.pulls.set(core, { ...host.pulls.get(core), ...delta });
					return "";
				};
			}),
		).rejects.toThrow(`Promotion PR changed. Review ${recordUrl}`);
	const armed = /Auto-merge is enabled at .*and resume\. It may still merge\. Keep the hold\.$/;
	// Removed while it was followed, right after submitting, and by this run.
	await expect(
		submitRecord(() => {
			host.builds = 1000;
			host.beforeRead = (n) => {
				if (n !== 3) return;
				host.leave("manual");
				host.armed = true;
			};
		}),
	).rejects.toThrow(armed);
	await expect(
		submitRecord(() => {
			host.onEnqueue = () => {
				host.enqueue();
				host.leave("manual");
				host.armed = true;
				return "";
			};
		}),
	).rejects.toThrow(armed);
	await expect(
		submitRecord(() => {
			change({ position: 2 });
			host.onDequeue = () => {
				host.leave("manual");
				host.armed = true;
				return "{}";
			};
		}),
	).rejects.toThrow(armed);
	// A removal is not confirmed while the queue still lists the pull request.
	await expect(
		submitRecord(() => {
			change({ position: 2 });
			host.onDequeue = () => {
				host.leave("manual");
				host.others = [recordUrl];
				return "{}";
			};
		}),
	).rejects.toThrow(`Remove ${recordUrl} from the merge queue now. Keep the hold.`);
});

test("a rate limit ends the reads for an unclear outcome at once", async () => {
	const limited = () => {
		host.beforeRead = () => {
			throw cmdErr({ status: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" });
		};
	};
	let before = 0;
	const failure = await submitRecord(() => {
		host.onEnqueue = () => {
			host.enqueue();
			before = host.queueReads;
			limited();
			return "";
		};
	}).catch((error: Error) => error);
	expect(failure).toMatchObject({
		message: `Queue outcome unknown for ${recordUrl}. It may still merge. Keep the hold.`,
		cause: { message: expect.stringContaining("Wait for GitHub rate limits to reset") },
	});
	expect([host.queueReads - before, enqueues(), host.time]).toEqual([1, 1, 0]);

	await expect(
		submitRecord(() => {
			change({ position: 2 });
			host.onDequeue = () => {
				before = host.queueReads;
				limited();
				return "{}";
			};
		}),
	).rejects.toThrow(`Remove ${recordUrl} from the merge queue now. Keep the hold.`);
	expect([host.queueReads - before, dequeues()]).toEqual([1, 1]);
});

const change = (delta: Partial<QueueEntry>, at = 3) => {
	host.builds = 1000;
	host.beforeRead = (n) => {
		if (n === at && host.entry) Object.assign(host.entry, delta);
	};
};
test("an entry that would land something else is removed once", async () => {
	const wrong: [Partial<QueueEntry>, RegExp][] = [
		[{ position: 2 }, /it is at position 2/],
		[{ baseCommit: { oid: outside } }, /it builds on 7{40}/],
		[{ headCommit: groupCommit(outside, goodTree, [outside, tip]) }, /other parents/],
		[{ headCommit: groupCommit(outside, goodTree, [sha]) }, /other parents/],
		[{ headCommit: groupCommit(outside, goodTree, [sha, tip, outside]) }, /other parents/],
		[{ headCommit: groupCommit(outside, otherTree) }, /other content/],
	];
	for (const [delta, why] of wrong) {
		await expect(submitRecord(() => change(delta))).rejects.toThrow(
			new RegExp(`^Removed ${recordUrl} from the merge queue: .*${why.source}.*Keep the hold`),
		);
		expect([enqueues(), dequeues()]).toEqual([1, 1]);
	}
	// Every new commit is verified, not only the first.
	await expect(
		submitRecord(() => {
			host.builds = 1000;
			host.beforeRead = (n) => {
				if (n === 4 && host.entry) host.entry.headCommit = groupCommit("1f".repeat(20));
				if (n === 6 && host.entry) host.entry.headCommit = null;
				if (n === 8 && host.entry) host.entry.headCommit = groupCommit("2f".repeat(20), otherTree);
			};
		}),
	).rejects.toThrow(/2f2f.* has other content/);
	expect(host.queueReads).toBeGreaterThanOrEqual(8);
	expect(dequeues()).toBe(1);
});

test("an incomplete queue commit is never a reason to remove the entry", async () => {
	const nodes = [[{ oid: sha }, null], [{ oid: sha }, {}], [null], [{ oid: "" }, { oid: tip }]];
	for (const parents of nodes) {
		const headCommit = { ...groupCommit(outside), parents: { nodes: parents } };
		await expect(
			submitRecord(() => change({ headCommit } as unknown as Partial<QueueEntry>)),
		).rejects.toThrow(
			`Queue state unknown at ${recordUrl}. It may still merge. Keep the hold and resume.`,
		);
		expect([enqueues(), dequeues()]).toEqual([1, 0]);
	}
	// The next read is complete.
	const headCommit = { ...groupCommit(), parents: { nodes: [null] } };
	expect(
		await submitRecord(() => {
			host.builds = 6;
			host.beforeRead = (n) => {
				if (host.entry)
					host.entry.headCommit = (n === 3 ? headCommit : groupCommit()) as ReturnType<
						typeof groupCommit
					>;
			};
		}),
	).toBe(merged);
	expect(dequeues()).toBe(0);
	// Contradictory positions and malformed parent OIDs are re-read, never dequeued.
	for (const bad of [
		(read: any) => ({
			...read,
			mergeQueue: {
				entries: {
					totalCount: 2,
					nodes: [
						{ id: "MQE_1", position: 1, pullRequest: { id: "PR", url: recordUrl } },
						{ id: "MQE_other_0", position: 2, pullRequest: { id: "PR", url: follower } },
					],
				},
			},
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, position: 2 },
			},
		}),
		(read: any) => ({
			...read,
			mergeQueue: {
				entries: {
					totalCount: 6,
					nodes: Array.from({ length: 5 }, (_, i) => ({
						id: `MQE_other_${i}`,
						position: i + 1,
						pullRequest: { id: "PR", url: follower },
					})),
				},
			},
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: { ...read.pullRequest.mergeQueueEntry, position: 9 },
			},
		}),
		(read: any) => ({
			...read,
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: {
					...read.pullRequest.mergeQueueEntry,
					headCommit: {
						...groupCommit(outside),
						parents: { nodes: [{ oid: sha.slice(0, 12) }, { oid: tip }] },
					},
				},
			},
		}),
		(read: any) => ({
			...read,
			pullRequest: {
				...read.pullRequest,
				mergeQueueEntry: {
					...read.pullRequest.mergeQueueEntry,
					headCommit: {
						...groupCommit(outside),
						parents: { nodes: [{ oid: "   " }, { oid: tip }] },
					},
				},
			},
		}),
	]) {
		expect(
			await submitRecord(() => {
				host.builds = 6;
				host.respond = (read, n) => (n === 3 ? bad(read) : read);
			}),
		).toBe(merged);
		expect(dequeues()).toBe(0);
	}
});

test("a removal is reported only once GitHub confirms it", async () => {
	const jump = () => change({ position: 2 });
	const now = `Remove ${recordUrl} from the merge queue now. Keep the hold.`;
	const deny = (stderr: string) => () => {
		throw cmdErr({ status: 1, stderr });
	};
	for (const answer of [deny("gh: Forbidden (HTTP 403)"), deny(lost.server), () => "{}"]) {
		await expect(
			submitRecord(() => {
				jump();
				host.onDequeue = answer;
			}),
		).rejects.toThrow(now);
		expect(dequeues()).toBe(1);
	}
	// A failed dequeue stays unconfirmed while the entry ID remains listed with pullRequest: null.
	await expect(
		submitRecord(() => {
			jump();
			let failed = false;
			host.onDequeue = () => {
				failed = true;
				throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
			};
			host.respond = (read) =>
				failed
					? {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [{ id: "MQE_1", position: 1, pullRequest: null }],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: {
									nodes: [
										{ createdAt: new Date(host.time + 1000).toISOString(), reason: "manual" },
									],
								},
							},
						}
					: read;
		}),
	).rejects.toThrow(now);
	expect(dequeues()).toBe(1);
	// A replacement entry seen during dequeue reconciliation retains its identity and timestamp.
	for (const listedNull of [true, false]) {
		await expect(
			submitRecord(() => {
				jump();
				let stage = 0;
				let removedAt = "";
				let replacedAt = "";
				host.onDequeue = () => {
					stage = 1;
					removedAt = new Date(host.time + 1000).toISOString();
					replacedAt = new Date(host.time + 2000).toISOString();
					throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
				};
				host.respond = (read) => {
					if (stage === 0) return read;
					if (stage++ === 1)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 2,
									nodes: [
										{ id: "MQE_other_0", position: 1, pullRequest: { id: "PR", url: follower } },
										{ id: "MQE_2", position: 2, pullRequest: { id: "PR", url: recordUrl } },
									],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: true,
								mergeQueueEntry: {
									...read.pullRequest.mergeQueueEntry,
									id: "MQE_2",
									position: 2,
									enqueuedAt: replacedAt,
								},
								timelineItems: { nodes: [{ createdAt: removedAt, reason: "manual" }] },
							},
						};
					return {
						...read,
						mergeQueue: {
							entries: listedNull
								? { totalCount: 1, nodes: [{ id: "MQE_2", position: 1, pullRequest: null }] }
								: { totalCount: 0, nodes: [] },
						},
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: false,
							mergeQueueEntry: null,
							timelineItems: {
								nodes: [
									{
										createdAt: listedNull ? new Date(host.time + 1000).toISOString() : removedAt,
										reason: "manual",
									},
								],
							},
						},
					};
				};
			}),
		).rejects.toThrow(now);
		expect(dequeues()).toBe(1);
	}
	// Contradictory reads rejected by `unclear()` still preserve replacement entry evidence.
	for (const listedNull of [true, false]) {
		await expect(
			submitRecord(() => {
				jump();
				let stage = 0;
				let removedAt = "";
				let replacedAt = "";
				host.onDequeue = () => {
					stage = 1;
					removedAt = new Date(host.time + 1000).toISOString();
					replacedAt = new Date(host.time + 2000).toISOString();
					throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
				};
				host.respond = (read) => {
					if (stage === 0) return read;
					if (stage++ === 1)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [{ id: "MQE_2", position: 1, pullRequest: null }],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: true,
								mergeQueueEntry: {
									...read.pullRequest.mergeQueueEntry,
									id: "MQE_2",
									position: 1,
									enqueuedAt: replacedAt,
								},
								timelineItems: { nodes: [{ createdAt: removedAt, reason: "manual" }] },
							},
						};
					return {
						...read,
						mergeQueue: {
							entries: listedNull
								? { totalCount: 1, nodes: [{ id: "MQE_2", position: 1, pullRequest: null }] }
								: { totalCount: 0, nodes: [] },
						},
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: false,
							mergeQueueEntry: null,
							timelineItems: {
								nodes: [
									{
										createdAt: listedNull ? new Date(host.time + 1000).toISOString() : removedAt,
										reason: "manual",
									},
								],
							},
						},
					};
				};
			}),
		).rejects.toThrow(now);
		expect(dequeues()).toBe(1);
	}
	// Multiple matching listed nodes retain every entry ID and block removal until anchored.
	for (const mode of ["listedNull", "staleEvent", "lateEvent", "anchored"] as const) {
		await expect(
			submitRecord(() => {
				jump();
				let stage = 0;
				let removedAt = "";
				let replacedAt = "";
				host.onDequeue = () => {
					stage = 1;
					removedAt = new Date(host.time + 1000).toISOString();
					replacedAt = new Date(host.time + 2000).toISOString();
					throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
				};
				host.respond = (read) => {
					if (stage === 0) return read;
					const step = stage++;
					if (step === 1)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 2,
									nodes: [
										{ id: "MQE_1", position: 1, pullRequest: null },
										{ id: "MQE_2", position: 2, pullRequest: { id: "PR", url: recordUrl } },
									],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: {
									nodes: mode === "lateEvent" ? [] : [{ createdAt: removedAt, reason: "manual" }],
								},
							},
						};
					if (mode === "anchored" && step === 2)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [
										{
											id: "MQE_2",
											position: 1,
											enqueuedAt: replacedAt,
											pullRequest: { id: "PR", url: recordUrl },
										},
									],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: { nodes: [] },
							},
						};
					return {
						...read,
						mergeQueue: {
							entries:
								mode === "listedNull"
									? { totalCount: 1, nodes: [{ id: "MQE_2", position: 1, pullRequest: null }] }
									: { totalCount: 0, nodes: [] },
						},
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: false,
							mergeQueueEntry: null,
							timelineItems: {
								nodes: [
									{
										createdAt:
											mode === "staleEvent"
												? removedAt
												: mode === "anchored"
													? new Date(Date.parse(replacedAt) + 1000).toISOString()
													: new Date(host.time + 1000).toISOString(),
										reason: "manual",
									},
								],
							},
						},
					};
				};
			}),
		).rejects.toThrow(mode === "anchored" ? /^Removed / : now);
		expect(dequeues()).toBe(1);
	}
	// The answer was lost, but the entry is gone.
	await expect(
		submitRecord(() => {
			jump();
			host.onDequeue = () => {
				host.leave("manual");
				return deny(lost.transport)();
			};
		}),
	).rejects.toThrow(/^Removed /);
	// It merged first. The merge is still verified.
	const landFirst = (commit: string, parents?: string) =>
		submitRecord(() => {
			jump();
			host.onDequeue = () => {
				host.land(commit);
				if (parents) host.parents.set(commit, parents);
				return deny("gh: Pull request is not in the merge queue")();
			};
		});
	expect(await landFirst(merged)).toBe(merged);
	await expect(landFirst(merged, `${outside} ${tip}`)).rejects.toThrow(/Unexpected parents/);
	// The removal has its own minute, even when the queue clock is almost over.
	await expect(
		submitRecord(() => {
			host.builds = 1000;
			host.beforeRead = () => {
				if (host.time >= minutes(134.5) && host.entry) host.entry.position = 2;
			};
			host.onDequeue = () => "{}";
		}),
	).rejects.toThrow(now);
	expect(host.time).toBeGreaterThan(minutes(135));
});

test("partial enqueue evidence stays unanchored and lifecycle evidence survives retries", async () => {
	// Partial enqueue `{ id, enqueuedAt: null }` enters `unanchored` and blocks lagging removal
	// both when listed without a timestamp and when immediately omitted from the queue.
	for (const listFirst of [true, false]) {
		await expect(
			submitRecord(() => {
				host.time = minutes(5);
				host.removals = [{ createdAt: "1970-01-01T00:04:00Z", reason: "failed_checks" }];
				host.onEnqueue = () => ({
					data: {
						enqueuePullRequest: { mergeQueueEntry: { id: "MQE_partial", enqueuedAt: null } },
					},
				});
				host.respond = (read, n) => {
					if (n === 1)
						return { ...read, pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } } };
					if (listFirst && n === 2)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [{ id: "MQE_partial", position: 1, pullRequest: null }],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: { nodes: [] },
							},
						};
					return {
						...read,
						mergeQueue: { entries: { totalCount: 0, nodes: [] } },
						pullRequest: { ...read.pullRequest, isInMergeQueue: false, mergeQueueEntry: null },
					};
				};
			}),
		).rejects.toThrow(/Queue outcome unknown/);
		expect(enqueues()).toBe(1);
	}
	// Anchoring `MQE_partial` with a valid timestamp keeps stale removals blocked and allows fresh ones.
	await expect(
		submitRecord(() => {
			host.time = minutes(5);
			host.onEnqueue = () => ({
				data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_partial", enqueuedAt: null } } },
			});
			host.respond = (read, n) => {
				if (n === 1)
					return { ...read, pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } } };
				if (n === 2)
					return {
						...read,
						mergeQueue: {
							entries: {
								totalCount: 1,
								nodes: [
									{
										id: "MQE_partial",
										position: 1,
										enqueuedAt: "1970-01-01T00:05:00Z",
										pullRequest: { id: "PR", url: recordUrl },
									},
								],
							},
						},
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: false,
							mergeQueueEntry: null,
							timelineItems: { nodes: [] },
						},
					};
				return {
					...read,
					mergeQueue: { entries: { totalCount: 0, nodes: [] } },
					pullRequest: {
						...read.pullRequest,
						isInMergeQueue: false,
						mergeQueueEntry: null,
						timelineItems: {
							nodes: [
								{
									createdAt: n === 3 ? "1970-01-01T00:04:00Z" : "1970-01-01T00:05:10Z",
									reason: n === 3 ? "stale_checks" : "failed_checks",
								},
							],
						},
					},
				};
			};
		}),
	).rejects.toThrow(`The merge queue removed ${recordUrl} (failed_checks). Keep the hold`);
	expect(host.queueReads).toBe(4);
	// A verified merge still succeeds while `MQE_partial` remains unanchored.
	expect(
		await submitRecord(() => {
			host.time = minutes(5);
			host.onEnqueue = () => ({
				data: { enqueuePullRequest: { mergeQueueEntry: { id: "MQE_partial", enqueuedAt: null } } },
			});
			host.beforeRead = (n) => {
				if (n === 2) host.land();
			};
		}),
	).toBe(merged);

	// Contradictory replacement evidence seen during `watch()`'s `live()` poll survives into `reconcile()`.
	for (const listedNull of [true, false]) {
		await expect(
			submitRecord(() => {
				host.builds = 1000;
				const removedAt = "1970-01-01T00:00:12Z";
				const replacedAt = "1970-01-01T00:00:15Z";
				host.respond = (read, n) => {
					if (n < 3) return read;
					if (n === 3)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [{ id: "MQE_2", position: 1, pullRequest: null }],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: true,
								mergeQueueEntry: {
									...read.pullRequest.mergeQueueEntry,
									id: "MQE_2",
									position: 1,
									enqueuedAt: replacedAt,
								},
								timelineItems: { nodes: [{ createdAt: removedAt, reason: "manual" }] },
							},
						};
					return {
						...read,
						mergeQueue: {
							entries: listedNull
								? { totalCount: 1, nodes: [{ id: "MQE_2", position: 1, pullRequest: null }] }
								: { totalCount: 0, nodes: [] },
						},
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: false,
							mergeQueueEntry: null,
							timelineItems: { nodes: [{ createdAt: removedAt, reason: "manual" }] },
						},
					};
				};
			}),
		).rejects.toThrow(/Queue outcome unknown/);
	}
	expect(
		await submitRecord(() => {
			host.builds = 1000;
			host.beforeRead = (n) => {
				if (n === 5) host.land();
			};
			host.respond = (read, n) => {
				if (n === 3)
					return {
						...read,
						mergeQueue: {
							entries: {
								totalCount: 1,
								nodes: [{ id: "MQE_2", position: 1, pullRequest: null }],
							},
						},
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: true,
							mergeQueueEntry: {
								...read.pullRequest.mergeQueueEntry,
								id: "MQE_2",
								position: 1,
								enqueuedAt: "1970-01-01T00:00:15Z",
							},
							timelineItems: { nodes: [{ createdAt: "1970-01-01T00:00:12Z", reason: "manual" }] },
						},
					};
				if (n === 4)
					return {
						...read,
						mergeQueue: { entries: { totalCount: 0, nodes: [] } },
						pullRequest: {
							...read.pullRequest,
							isInMergeQueue: false,
							mergeQueueEntry: null,
							timelineItems: { nodes: [{ createdAt: "1970-01-01T00:00:12Z", reason: "manual" }] },
						},
					};
				return read;
			};
		}),
	).toBe(merged);

	// Replacement evidence gathered in an earlier `reconcile()` survives into a later `remove()`.
	for (const listedNull of [true, false]) {
		await expect(
			submitRecord(() => {
				host.builds = 1000;
				const removedAt = "1970-01-01T00:00:21Z";
				const replacedAt = "1970-01-01T00:00:22Z";
				let dequeued = false;
				host.onDequeue = () => {
					dequeued = true;
					throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
				};
				host.beforeRead = (n) => {
					if (n === 5 && host.entry) host.entry.position = 2;
				};
				host.respond = (read, n) => {
					if (n === 3)
						return {
							...read,
							mergeQueue: { entries: { totalCount: 0, nodes: [] } },
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: { nodes: [] },
							},
						};
					if (n === 4)
						return {
							...read,
							mergeQueue: {
								entries: {
									totalCount: 1,
									nodes: [{ id: "MQE_2", position: 1, pullRequest: null }],
								},
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: true,
								mergeQueueEntry: {
									...read.pullRequest.mergeQueueEntry,
									id: "MQE_2",
									position: 1,
									enqueuedAt: replacedAt,
								},
								timelineItems: { nodes: [{ createdAt: removedAt, reason: "manual" }] },
							},
						};
					if (dequeued)
						return {
							...read,
							mergeQueue: {
								entries: listedNull
									? { totalCount: 1, nodes: [{ id: "MQE_2", position: 1, pullRequest: null }] }
									: { totalCount: 0, nodes: [] },
							},
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: {
									nodes: [
										{
											createdAt: listedNull ? new Date(host.time + 1000).toISOString() : removedAt,
											reason: "manual",
										},
									],
								},
							},
						};
					return read;
				};
			}),
		).rejects.toThrow(`Remove ${recordUrl} from the merge queue now. Keep the hold.`);
		expect(dequeues()).toBe(1);
	}

	// Pre-submission removal events stay in the watermark across waiting polls and contradictory
	// retries, even if the event disappears before an ambiguous enqueue and later reappears.
	for (const waitMode of ["hold", "retry"] as const) {
		for (const answer of ["null", "drop"] as const) {
			expect(
				await submitRecord(() => {
					host.time = minutes(5);
					if (waitMode === "hold") host.authorize = false;
					host.beforeRead = (n) => {
						if (waitMode === "hold" && n === 2) host.holdValue = pair;
						if (n === 4) host.land();
					};
					host.onEnqueue = () => {
						if (answer === "null")
							return {
								data: { enqueuePullRequest: { mergeQueueEntry: { id: null, enqueuedAt: null } } },
							};
						throw cmdErr({ status: 1, stderr: lost.transport });
					};
					host.respond = (read, n) => {
						if (n === 1)
							return {
								...read,
								pullRequest: {
									...read.pullRequest,
									...(waitMode === "retry" && { isMergeQueueEnabled: false }),
									timelineItems: {
										nodes: [{ createdAt: "1970-01-01T00:04:00Z", reason: "stale_manual" }],
									},
								},
							};
						if (n === 2)
							return {
								...read,
								pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } },
							};
						if (n === 3)
							return {
								...read,
								mergeQueue: { entries: { totalCount: 0, nodes: [] } },
								pullRequest: {
									...read.pullRequest,
									isInMergeQueue: false,
									mergeQueueEntry: null,
									timelineItems: {
										nodes: [{ createdAt: "1970-01-01T00:04:00Z", reason: "stale_manual" }],
									},
								},
							};
						return read;
					};
				}),
			).toBe(merged);
			expect(enqueues()).toBe(1);
		}
	}
	await expect(
		submitRecord(() => {
			host.time = minutes(5);
			host.authorize = false;
			host.beforeRead = (n) => {
				if (n === 2) host.holdValue = pair;
			};
			host.onEnqueue = () => ({
				data: { enqueuePullRequest: { mergeQueueEntry: { id: null, enqueuedAt: null } } },
			});
			host.respond = (read, n) => {
				if (n === 1)
					return {
						...read,
						pullRequest: {
							...read.pullRequest,
							timelineItems: {
								nodes: [{ createdAt: "1970-01-01T00:04:00Z", reason: "stale_manual" }],
							},
						},
					};
				if (n === 2)
					return {
						...read,
						pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } },
					};
				return {
					...read,
					mergeQueue: { entries: { totalCount: 0, nodes: [] } },
					pullRequest: {
						...read.pullRequest,
						isInMergeQueue: false,
						mergeQueueEntry: null,
						timelineItems: {
							nodes: [{ createdAt: "1970-01-01T00:06:00Z", reason: "failed_checks" }],
						},
					},
				};
			};
		}),
	).rejects.toThrow(`The merge queue removed ${recordUrl} (failed_checks). Keep the hold`);

	// Reconciliation returning a misplaced queued entry at or past the queue deadline never dequeues.
	for (const atMs of [minutes(135), minutes(135) + 10_000]) {
		await expect(
			submitRecord(() => {
				host.builds = 1000;
				host.respond = (read) => {
					if (host.time < minutes(134) + 40_000) return read;
					if (host.time < atMs)
						return {
							...read,
							mergeQueue: { entries: { totalCount: 0, nodes: [] } },
							pullRequest: {
								...read.pullRequest,
								isInMergeQueue: false,
								mergeQueueEntry: null,
								timelineItems: { nodes: [] },
							},
						};
					return {
						...read,
						pullRequest: {
							...read.pullRequest,
							mergeQueueEntry: {
								...read.pullRequest.mergeQueueEntry,
								baseCommit: { oid: outside },
							},
						},
					};
				};
			}),
		).rejects.toThrow(
			`Still queued at ${recordUrl}. It may still merge. Keep the hold and resume.`,
		);
		expect(dequeues()).toBe(0);
	}
	expect(
		await submitRecord(() => {
			host.builds = 1000;
			host.beforeRead = () => {
				if (host.time >= minutes(135) + 10_000) host.land();
			};
			host.respond = (read) => {
				if (read.pullRequest.state !== "OPEN" || host.time < minutes(134) + 40_000) return read;
				return {
					...read,
					mergeQueue: { entries: { totalCount: 0, nodes: [] } },
					pullRequest: {
						...read.pullRequest,
						isInMergeQueue: false,
						mergeQueueEntry: null,
						timelineItems: { nodes: [] },
					},
				};
			};
		}),
	).toBe(merged);

	// The 135-minute queue clock starts before the enqueue command runs, not after it returns.
	for (const answer of ["ok", "drop"] as const) {
		for (const atMs of [minutes(135), minutes(135) + 10_000]) {
			await expect(
				submitRecord(() => {
					host.builds = 1000;
					host.onEnqueue = () => {
						const { id, enqueuedAt } = host.enqueue();
						host.time += 30_000;
						if (answer === "ok")
							return { data: { enqueuePullRequest: { mergeQueueEntry: { id, enqueuedAt } } } };
						throw cmdErr({ status: 1, stderr: lost.transport });
					};
					host.respond = (read) => {
						if (host.time < minutes(134) + 40_000) return read;
						if (host.time < atMs)
							return {
								...read,
								mergeQueue: { entries: { totalCount: 0, nodes: [] } },
								pullRequest: {
									...read.pullRequest,
									isInMergeQueue: false,
									mergeQueueEntry: null,
									timelineItems: { nodes: [] },
								},
							};
						return {
							...read,
							pullRequest: {
								...read.pullRequest,
								mergeQueueEntry: {
									...read.pullRequest.mergeQueueEntry,
									baseCommit: { oid: outside },
								},
							},
						};
					};
				}),
			).rejects.toThrow(
				`Still queued at ${recordUrl}. It may still merge. Keep the hold and resume.`,
			);
			expect(dequeues()).toBe(0);
		}
	}

	// Pre-submission removal events stay recorded for the pinned PR even on a stale or missing head.
	for (const badHead of [outside, undefined]) {
		for (const answer of ["null", "drop"] as const) {
			expect(
				await submitRecord(() => {
					host.time = minutes(5);
					host.authorize = false;
					host.beforeRead = (n) => {
						if (n === 2) host.holdValue = pair;
						if (n === 5) host.land();
					};
					host.onEnqueue = () => {
						if (answer === "null")
							return {
								data: { enqueuePullRequest: { mergeQueueEntry: { id: null, enqueuedAt: null } } },
							};
						throw cmdErr({ status: 1, stderr: lost.transport });
					};
					host.respond = (read, n) => {
						if (n === 2)
							return {
								...read,
								pullRequest: {
									...read.pullRequest,
									isMergeQueueEnabled: false,
									headRefOid: badHead,
									timelineItems: {
										nodes: [{ createdAt: "1970-01-01T00:04:00Z", reason: "manual" }],
									},
								},
							};
						if (n === 3)
							return {
								...read,
								pullRequest: { ...read.pullRequest, timelineItems: { nodes: [] } },
							};
						if (n === 4)
							return {
								...read,
								mergeQueue: { entries: { totalCount: 0, nodes: [] } },
								pullRequest: {
									...read.pullRequest,
									isInMergeQueue: false,
									mergeQueueEntry: null,
									timelineItems: {
										nodes: [{ createdAt: "1970-01-01T00:04:00Z", reason: "manual" }],
									},
								},
							};
						return read;
					};
				}),
			).toBe(merged);
			expect(enqueues()).toBe(1);
		}
	}
});

test("a queued record is watched through problems that do not change what lands", async () => {
	expect(
		await submitRecord(() => {
			host.builds = 8;
			host.beforeRead = (n) => {
				if (n === 3) host.others = [follower];
				if (n === 4) host.holdValue = "open";
				if (n === 5 && host.entry) host.entry.state = "UNMERGEABLE";
			};
		}),
	).toBe(merged);
	expect(times(`Remove ${follower} from the merge queue. Only the record`)).toBe(1);
	expect(times(`MERGE_QUEUE_HOLD changed. Run ${holdCommand}`)).toBe(1);
	expect(times("as unmergeable")).toBe(1);
	expect(dequeues()).toBe(0);
});

test("a changed pull request or a failed read never removes the entry", async () => {
	const at = (n: number, delta: Record<string, unknown>) => () => {
		host.builds = 1000;
		host.respond = (read, step) =>
			step >= n ? { ...read, pullRequest: { ...read.pullRequest, ...delta } } : read;
	};
	await expect(submitRecord(at(3, { headRefOid: outside }))).rejects.toThrow(
		`Remove ${recordUrl} from the merge queue by hand and keep the hold`,
	);
	await expect(submitRecord(at(3, { autoMergeRequest: { enabledAt: "now" } }))).rejects.toThrow(
		/Auto-merge is enabled.*It is also queued and may still merge\. Keep the hold/,
	);
	const unknown = `Queue state unknown at ${recordUrl}. It may still merge. Keep the hold and resume.`;
	await expect(submitRecord(at(3, { isInMergeQueue: null }))).rejects.toThrow(unknown);
	const orig = host.execute;
	for (const fails of ["name=rolebook", "/actions/variables/"]) {
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (host.queueReads >= 2 && args.some((arg) => arg.includes(fails)))
				throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await expect(submitRecord(set({ builds: 1000 }))).rejects.toThrow(unknown);
		expect([enqueues(), dequeues()]).toEqual([1, 0]);
	}
});

test("a queue that does not build is reported after ten minutes", async () => {
	const idle = () => change({ headCommit: null, baseCommit: null });
	await expect(submitRecord(idle)).rejects.toThrow(/queued but not building.*Keep the hold/);
	expect(host.time).toBeGreaterThanOrEqual(minutes(10));
	expect(host.time).toBeLessThan(minutes(12));
	expect(dequeues()).toBe(0);
	// A commit in between starts the ten minutes again.
	expect(
		await submitRecord(() => {
			host.builds = 60;
			host.beforeRead = (n) => {
				if (host.entry) host.entry.headCommit = n % 25 === 0 ? groupCommit() : null;
			};
		}),
	).toBe(merged);
});

test("adopt an existing entry under the same conditions as a new one", async () => {
	const adopt = (arrange: () => void = () => undefined) =>
		submitRecord(() => {
			openRecord();
			host.enqueue("someone");
			arrange();
		});
	expect(await adopt()).toBe(merged);
	expect(enqueues()).toBe(0);
	expect(printed()).toContain(`Following ${recordUrl}, queued by someone`);
	// A queued pull request can report another merge state.
	expect(await adopt(() => openRecord({ mergeStateStatus: "UNKNOWN" }))).toBe(merged);
	expect(
		await adopt(() => {
			if (host.entry) host.entry.enqueuer = null;
		}),
	).toBe(merged);
	expect(printed()).toContain(`Following ${recordUrl}, queued by an unknown user`);

	const { rule } = host;
	const refusals: [() => void, RegExp][] = [
		[set({ holdValue: "all" }), /MERGE_QUEUE_HOLD is all/],
		[set({ holdValue: "open" }), /MERGE_QUEUE_HOLD is open/],
		[() => host.others.push(follower), /merge queue also has/],
		[() => openRecord({ reviewDecision: "CHANGES_REQUESTED" }), /review required/],
		[() => openRecord({ reviewDecision: "REVIEW_REQUIRED" }), /review or checks/],
		[() => openRecord({ isDraft: true }), /review required/],
		[set({ fault: "checks" }), /required checks missing/],
		[() => host.heads.set(core, outside), /main moved/],
		[set({ rule: { ...rule, grouping_strategy: "HEADGREEN" } }), /rules changed/],
	];
	for (const [arrange, reason] of refusals) {
		host.rule = rule;
		const refused = adopt(arrange);
		await expect(refused).rejects.toThrow(reason);
		await expect(refused).rejects.toThrow(/Cannot adopt.*[\s\S]*may still merge\. Keep the hold/);
		expect([enqueues(), dequeues()]).toEqual([0, 0]);
	}
	host.rule = rule;
	// Behind another entry it would not land on its base.
	await expect(
		adopt(() => {
			if (host.entry) host.entry.position = 2;
		}),
	).rejects.toThrow(/^Removed /);
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		if (args.some((arg) => arg.includes("/actions/variables/")))
			throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	await expect(adopt()).rejects.toThrow(/Queue state unknown/);
	expect(dequeues()).toBe(0);
});

test("a record that lands during adoption is verified, not reported as a moved main", async () => {
	const orig = host.execute;
	const during = (move: () => void) => {
		let moved = false;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (!moved && args.some((arg) => arg.includes("latestReviews"))) {
				moved = true;
				move();
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		return submitRecord(() => {
			openRecord();
			host.enqueue("someone");
			host.builds = 1000;
		});
	};
	expect(await during(() => host.land())).toBe(merged);
	expect([enqueues(), dequeues(), host.queueReads]).toEqual([0, 0, 2]);
	// The merge is still verified.
	await expect(
		during(() => {
			host.land();
			host.parents.set(merged, `${outside} ${tip}`);
		}),
	).rejects.toThrow(/Unexpected parents/);
	// Something else landed.
	await expect(during(() => host.heads.set(core, outside))).rejects.toThrow(
		/Cannot adopt.*main moved from a{40}/,
	);
	expect(host.queueReads).toBe(2);
	expect(dequeues()).toBe(0);
});

test("a new commit has to sit directly on the base before it is pushed", async () => {
	for (const parents of [outside, `${sha} ${outside}`]) {
		await expect(
			submitRecord(() => {
				host.parents.set(tip, parents);
			}),
		).rejects.toThrow(`The new commit ${tip} is not based directly on ${sha}`);
		expect(host.calls.some((c) => /^git push|^gh pr create/.test(c))).toBe(false);
	}
});

test("a replaced entry is checked again before it is followed", async () => {
	const replace = (after: () => void) => () => {
		host.builds = 6;
		host.beforeRead = (n) => {
			if (n !== 4) return;
			host.leave("manual");
			host.enqueue("someone", "MQE_2");
			after();
		};
	};
	expect(await submitRecord(replace(() => undefined))).toBe(merged);
	expect(times(`Following ${recordUrl}, queued by someone`)).toBe(1);
	expect(enqueues()).toBe(1);
	const { rule } = host;
	await expect(submitRecord(replace(set({ holdValue: "all" })))).rejects.toThrow(/Cannot adopt/);
	// The rules are read again too.
	await expect(
		submitRecord(replace(set({ rule: { ...rule, merge_method: "SQUASH" } }))),
	).rejects.toThrow(/rules changed/);
	host.rule = rule;
	const twice = [{ type: "merge_queue", parameters: rule }];
	await expect(submitRecord(replace(set({ rulePages: [twice, twice] })))).rejects.toThrow(
		/expected exactly one merge queue rule/,
	);
	host.rulePages = undefined;
	// It left and came back between two reads.
	expect(
		await submitRecord(() => {
			host.builds = 6;
			host.beforeRead = (n) => {
				if (n === 4) host.entry = null;
				if (n === 5) host.enqueue("someone", "MQE_2");
			};
		}),
	).toBe(merged);
	expect(times("queued by someone")).toBe(1);
});

test("review, queue and verification each have their own clock", async () => {
	// Submitted late in the review clock, and merged long after it ended.
	expect(
		await submitRecord(() => {
			host.authorize = false;
			host.builds = 300;
			host.beforeRead = () => {
				if (host.time >= minutes(130)) host.holdValue = pair;
			};
		}),
	).toBe(merged);
	expect(host.time).toBeGreaterThan(minutes(225));

	// The queue clock ends without removing the record.
	const still = `Still queued at ${recordUrl}. It may still merge. Keep the hold and resume.`;
	await expect(submitRecord(set({ builds: 1000 }))).rejects.toThrow(still);
	expect(host.time).toBe(minutes(135));
	expect(dequeues()).toBe(0);
	// The same when the clock ends while the hold is read.
	const orig = host.execute;
	system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
		const answer = orig(tool, args, options);
		if (args.some((arg) => arg.includes("/actions/variables/")) && host.queueReads === 5)
			host.time += minutes(200);
		return answer;
	}) as typeof system.execFileSync;
	await expect(submitRecord(set({ builds: 1000 }))).rejects.toThrow(still);

	// A merge first seen after every other clock ended is still verified.
	let fetchTimeout: number | undefined;
	system.execFileSync = ((
		tool: string,
		args: string[],
		options: Parameters<typeof orig>[2] & { timeout?: number },
	) => {
		if (tool === "git" && args[0] === "fetch") fetchTimeout = options.timeout;
		return orig(tool, args, options);
	}) as typeof system.execFileSync;
	expect(
		await submitRecord(() => {
			host.beforeRead = (n) => {
				if (n !== 4) return;
				host.builds = 0;
				host.time += minutes(300);
			};
			host.builds = 1000;
		}),
	).toBe(merged);
	expect(host.time).toBeGreaterThan(minutes(300));
	expect(fetchTimeout).toBe(60_000);
});

test("direct merges confirm on their own clock and name any queue or auto-merge they find", async () => {
	const submit = () =>
		propose(join(host.home, "rolebook"), direct, sha, "release/test", "Record", "Guide");
	const orig = host.execute;
	const onMerge = (after: () => string) => {
		host.pulls.clear();
		host.heads.clear();
		host.queues.clear();
		host.armed = false;
		host.time = 0;
		host.limit = minutes(200);
		host.calls = [];
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (tool === "gh" && args[1] === "merge") {
				host.calls.push("gh pr merge");
				return after();
			}
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
	};
	// Submitted near the end of the review clock, it still gets three minutes.
	onMerge(() => {
		host.time = minutes(134.9);
		return "";
	});
	await expect(submit()).rejects.toThrow(/Merge confirmation timed out/);
	expect(host.time).toBe(minutes(137.9));

	onMerge(() => {
		host.queues.add(core);
		return "";
	});
	await expect(submit()).rejects.toThrow(/found a merge queue at/);
	onMerge(() => {
		host.queues.add(core);
		host.enqueue();
		host.builds = 1000;
		return "";
	});
	await expect(submit()).rejects.toThrow(/found a merge queue and a queue entry at/);
	host.entry = null;
	onMerge(() => {
		host.armed = true;
		throw cmdErr({ status: 1, stderr: lost.transport });
	});
	await expect(submit()).rejects.toThrow(/found an auto-merge request at.*may still merge/);
	expect(host.calls.filter((c) => c === "gh pr merge")).toHaveLength(1);

	// Before submission both stop the promotion.
	onMerge(() => "");
	host.armed = true;
	await expect(submit()).rejects.toThrow(/Auto-merge is enabled/);
	onMerge(() => "");
	host.queues.add(core);
	await expect(submit()).rejects.toThrow(/no longer merges in direct mode/);
	expect(host.calls).not.toContain("gh pr merge");

	// Merged by someone else between the two reads.
	onMerge(() => "");
	host.beforeRead = (n) => {
		if (n === host.queueReads) {
			host.heads.set(core, merged);
			host.pulls.set(core, {
				...host.pulls.get(core),
				state: "MERGED",
				mergeCommit: { oid: merged },
			});
		}
	};
	expect(await submit()).toBe(merged);
	expect(host.calls).not.toContain("gh pr merge");
});

test("direct promotions send the same mutations as before", async () => {
	await main(["publish", sha]);
	const mutations = host.calls.filter((c) =>
		/^(git (commit|tag|push)|gh (pr (create|merge)|workflow|release)) ?/.test(c),
	);
	const mergeOf = (repo: string) =>
		`gh pr merge https://github.com/${repo}/pull/1 --merge --match-head-commit ${tip}`;
	expect(mutations.filter((c) => c.startsWith("gh pr merge"))).toEqual(
		[core, skills, website].map(mergeOf),
	);
	expect(mutations.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual([
		"gh workflow run",
		...[core, skills, website].flatMap((repo) => [
			"git commit -s",
			"git push origin",
			"gh pr create",
			"gh pr merge",
			...(repo === website ? [] : ["git tag -a", "git push origin"]),
		]),
		"gh release create",
	]);
	expect(enqueues() + dequeues()).toBe(0);
	expect(host.calls.some((c) => c.includes("MERGE_QUEUE_HOLD"))).toBe(false);
	expect(printed().some((line) => line.includes("MERGE_QUEUE_HOLD"))).toBe(false);
	expect(read<{ mergeMode: string }>(candidateFile()).mergeMode).toBe("direct");
});

test("rehearse a full release through the queue, then every hold reminder", async () => {
	useQueue();
	await main(["publish", sha]);
	expect(read<{ mergeMode: string }>(candidateFile()).mergeMode).toBe("queue");
	expect([enqueues(), dequeues()]).toEqual([1, 0]);
	// The other two repositories merge directly.
	expect(host.calls.filter((c) => c.startsWith("gh pr merge"))).toEqual(
		[skills, website].map(
			(repo) => `gh pr merge https://github.com/${repo}/pull/1 --merge --match-head-commit ${tip}`,
		),
	);
	expect(host.tags.get(`refs/tags/${waveTag}`)).toBe(sha);
	expect(host.releases).toHaveLength(1);
	expect(printed().at(-1)).toBe("Set MERGE_QUEUE_HOLD to open.");
	// The coordinator only ever reads the variable.
	expect(host.calls.some((c) => c.startsWith("gh variable"))).toBe(false);

	const reminder = async (value: string | undefined) => {
		host.holdValue = value;
		await resume();
		return printed().at(-1);
	};
	const held = "The queue is held. Reopen it only if no other promotion is active.";
	const foreign = "This hold belongs to another promotion. Leave it.";
	host.checks = 1;
	expect(await reminder(pair)).toBe("Set MERGE_QUEUE_HOLD to open.");
	expect(await reminder("all")).toBe(held);
	for (const other of [`record:${outside}:${tip}`, `record:${sha}:${outside}`, `record:${sha}:`])
		expect(await reminder(other)).toBe(foreign);
	expect(await reminder("open")).toBe("MERGE_QUEUE_HOLD is open.");
	expect(await reminder(undefined)).toBe("MERGE_QUEUE_HOLD is unset.");
	expect(enqueues()).toBe(1);

	// The same on a checkpoint replay.
	const saved = { tag: waveTag, title: "T", body: "B", sha, releaseRecord: merged, runUrl: "u" };
	const replay = async (value: string | undefined) => {
		put(host.state, "github-release.json", saved);
		return reminder(value);
	};
	const warn = spyOn(console, "warn").mockImplementation(() => undefined);
	try {
		expect(await replay(pair)).toBe("Set MERGE_QUEUE_HOLD to open.");
		expect(await replay("all")).toBe(held);
		for (const other of [`record:${outside}:${tip}`, `record:${sha}:${outside}`, `record:${sha}:`])
			expect(await replay(other)).toBe(foreign);
		// Without a readable second parent, no value can be this promotion's.
		host.parents.set(merged, sha);
		await replay(pair);
		expect(warn.mock.calls.at(-1)?.[0]).toContain("Could not read MERGE_QUEUE_HOLD");
		host.parents.set(merged, `${sha} ${tip}`);
		const orig = host.execute;
		system.execFileSync = ((tool: string, args: string[], options: Parameters<typeof orig>[2]) => {
			if (args.some((arg) => arg.includes("/actions/variables/")))
				throw cmdErr({ status: 1, stderr: "gh: Forbidden (HTTP 403)" });
			return orig(tool, args, options);
		}) as typeof system.execFileSync;
		await replay("all");
		expect(warn.mock.calls.at(-1)?.[0]).toContain("Could not read MERGE_QUEUE_HOLD");
		expect(existsSync(join(host.state, "github-release.json"))).toBe(false);
	} finally {
		warn.mockRestore();
	}
});

test("a documentation promotion never claims a record's hold", async () => {
	host.docs = true;
	useQueue();
	await main(["docs", sha]);
	expect(printed().at(-1)).toBe("Set MERGE_QUEUE_HOLD to open.");
	for (const value of [pair, `record:${sha}:${outside}`, `record:${sha}:`]) {
		host.holdValue = value;
		await resume();
		expect(printed().at(-1)).toBe("This hold belongs to another promotion. Leave it.");
	}
});

test("resume a queued, a merged and an unsubmitted record with the saved mode", async () => {
	const queueCandidate = (delta: Record<string, unknown> = {}) => {
		recorded({ mergeMode: "queue", ...delta } as Candidate);
		host.tags.clear();
		host.heads.delete(core);
		host.parents.clear();
		host.queueReads = 0;
		host.builds = 2;
		host.calls = [];
		useQueue(pair);
		host.pulls.set(core, { ...recordPull, state: "OPEN", mergeCommit: null });
	};
	// Interrupted before the mutation, after it, and after the merge.
	queueCandidate();
	await resume();
	expect(enqueues()).toBe(1);
	queueCandidate();
	host.enqueue();
	await resume();
	expect(enqueues()).toBe(0);
	queueCandidate();
	host.enqueue();
	host.land();
	// An emergency rollback removed the rule after the merge.
	host.queues.clear();
	await resume();
	expect(enqueues()).toBe(0);
	expect(host.tags.get(`refs/tags/${waveTag}`)).toBe(sha);

	// A candidate without the field merges directly, and never into a queue.
	queueCandidate({ mergeMode: undefined });
	await expect(resume()).rejects.toThrow(/no longer merges in direct mode/);
	host.queues.clear();
	await resume();
	expect(host.calls.filter((c) => c.startsWith(`gh pr merge ${recordUrl}`))).toHaveLength(1);
	queueCandidate({ mergeMode: "squash" });
	await expect(resume()).rejects.toThrow(/Invalid saved merge mode/);
});

test("the npm tag needs the record's hold, an empty queue and an unmoved main", async () => {
	const file = "candidate.json";
	const landedRecord = () => {
		recorded({ mergeMode: "queue" } as Candidate);
		host.tags.clear();
		host.parents.set(merged, `${sha} ${tip}`);
		host.others = [];
		useQueue(pair);
	};
	const stops: [() => void, RegExp][] = [
		[() => host.others.push(follower), /not created yet\. Remove .*pull\/2 from the merge queue/],
		[set({ holdValue: "open" }), /not created yet\. Restore the hold with gh variable set/],
		[set({ holdValue: "all" }), /Restore the hold with/],
		[() => host.heads.set(core, followup), /main moved past the release record/],
	];
	for (const [arrange, error] of stops) {
		landedRecord();
		arrange();
		await expect(resume()).rejects.toThrow(error);
		expect(host.tags.size).toBe(0);
		expect(host.pulls.has(skills)).toBe(false);
	}
	expect(read(join(host.state, file))).toMatchObject({ mergeMode: "queue" });
	host.heads.set(core, merged);
	landedRecord();
	host.others.push(...Array.from({ length: 5 }, (_, n) => `${core}/pull/${n + 2}`));
	host.respond = (state) => ({
		...state,
		mergeQueue: { entries: { totalCount: 7, nodes: [{ pullRequest: null }] } },
	});
	expect(() => assertHeld(core, merged, pair)).toThrow(/an unknown pull request, 6 more/);
	host.respond = () => null;
	expect(() => assertHeld(core, merged, pair)).toThrow(/Cannot read the merge queue/);
	host.respond = undefined;
	// Once the tag exists, neither matters.
	landedRecord();
	await resume();
	host.others.push(follower);
	host.holdValue = "open";
	await resume();
	expect(host.calls.filter((c) => c === `git push origin refs/tags/${waveTag}`)).toHaveLength(1);
});
