import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChangesets } from "../../.github/scripts/changeset-check";
import { publishRelease, type ReleasePlan } from "../../.github/scripts/npm-publish";
import { loadReleasePlan, prepareRelease } from "../../.github/scripts/release-plan";
import { audit, baseline, checkOutput, docsDigest } from "./audit";
import {
	assertStableVersions,
	checkpointFile,
	completeWave,
	runLink,
	scanRelease,
	type WaveRelease,
	waveRelease,
	waveTag,
} from "./github";
import {
	apiGet,
	apiGetRaw,
	gh,
	git,
	gitRead,
	head,
	isFetchRateLimit,
	run,
	scan,
	system,
} from "./io";
import {
	core,
	website,
	skills,
	inventoryPath,
	installPath,
	mcpManifestPath,
	persist,
	recordRelease,
	requireSha,
	read,
	write,
	validatePaths,
} from "./policy";
import {
	approvedRun,
	digest,
	fetchJson,
	identifyRun,
	inspectTarballs,
	lookupRun,
	versions,
} from "./registry";
import {
	assertHeld,
	assertReviewed,
	clone,
	findPull,
	hold,
	live,
	type MergeMode,
	onMain,
	propose,
	queued,
	tag,
	type Target,
	unchanged,
	unusable,
} from "./repositories";

const root = join(import.meta.dir, "../..");
const requiredChecks = ["Affected checks", "CI Gate"] as const;
const sourceTarget = (mode: MergeMode): Target => ({
	repo: core,
	mode,
	checks: requiredChecks,
	hold: mode === "queue",
});
const directTarget = (repo: string): Target => ({ repo, mode: "direct", checks: [], hold: false });
type Snapshot = {
	sha: string;
	site: string;
	bundle: string;
	digest: string;
	kind: "docs" | "publish";
	// How source `main` merged when the promotion started. Older candidates merged directly.
	mergeMode?: MergeMode;
	run?: string;
	// The website commit the pin PR for `siteRecord` is proposed from.
	siteBase?: string;
	siteRecord?: string;
	// The verified merge of this candidate's latest pin PR.
	siteMerge?: string;
	// The verified merge of this candidate's latest skills promotion.
	skillsBase?: string;
};
type Save = () => void;
const recovery = "See Moved release bases in docs/RELEASING.md.";
type Inventory = {
	packages: { directory: string; name: string; latestPublished: string | null }[];
};
export const planner = { loadReleasePlan, prepareRelease, publishRelease, checkChangesets };
async function status(dir: string) {
	const loaded = await planner.loadReleasePlan(dir);
	rmSync(loaded.staging, { recursive: true, force: true });
	return loaded.document;
}
async function registryBaseline(dir: string) {
	for (const row of read<Inventory>(join(dir, inventoryPath)).packages) {
		if (row.latestPublished === null) continue;
		const latest = await fetchJson(
			`https://registry.npmjs.org/${encodeURIComponent(row.name)}/latest`,
		);
		if (latest.name !== row.name || latest.version !== row.latestPublished)
			throw new Error(
				`${
					row.name
				} differs from the release inventory. Reconcile or resume the previous release first.`,
			);
	}
}
export function testInstall(tmp: string, out: string, sha: string) {
	const tarballs = inspectTarballs(out, sha);
	const consumer = join(tmp, "install");
	mkdirSync(consumer);
	try {
		write(join(consumer, "package.json"), { private: true });
		run(consumer, [
			"npm",
			"install",
			"--no-audit",
			"--no-fund",
			"--ignore-scripts",
			"--strict-peer-deps",
			"--registry=https://registry.npmjs.org",
			...tarballs.map((t) => t.tarballPath),
		]);
		for (const t of tarballs) {
			const pkg = read<{ version: string }>(join(consumer, "node_modules", t.name, "package.json"));
			if (pkg.version !== t.version) throw new Error(`Wrong installed version for ${t.name}`);
		}
	} finally {
		rmSync(consumer, { recursive: true, force: true });
	}
}
export const contractManifest =
	"packages/sharing-testkit/fixtures/decision-contract-v1/manifest.json";

function recordCoreVersion(dir: string, plan: ReleasePlan) {
	const core = plan.releases.find((release) => release.name === "@rolebook/core");
	if (!core || core.oldVersion === core.newVersion) return;
	const path = join(dir, contractManifest);
	const source = readFileSync(path, "utf8");
	const pin = JSON.parse(source).core;
	if (pin.package !== core.name || pin.version !== core.oldVersion)
		throw new Error("Stale decision-contract Core version");
	// Keep the formatter's output intact. Never refresh source hashes or decision expectations.
	const changed = source.replace(
		/("core"\s*:\s*\{\s*"package"\s*:\s*"@rolebook\/core"\s*,\s*"version"\s*:\s*)"[^"]+"/,
		(_, prefix) => prefix + JSON.stringify(core.newVersion),
	);
	if (JSON.parse(changed).core.version !== core.newVersion)
		throw new Error("Unexpected decision-contract Core pin format");
	writeFileSync(path, changed);
	run(dir, [
		"bun",
		"packages/sharing-testkit/prototypes/decision-contract/cli/generate-fixtures.ts",
		"--check",
	]);
	git(dir, "add", "--", contractManifest);
}

export function applyRecord(dir: string, artifacts: string, date: string) {
	const plan = read<ReleasePlan>(join(artifacts, "release-plan.json"));
	git(dir, "update-index", "--refresh");
	git(dir, "apply", "--index", "--whitespace=nowarn", join(artifacts, "release.patch"));
	const files = git(dir, "diff", "--cached", "--name-only", "--no-renames", "-z")
		.split("\0")
		.filter(Boolean);
	const dirs = read<Inventory>(join(dir, inventoryPath)).packages.map((p) => p.directory);
	validatePaths(files, dirs);
	for (const file of files.filter((f) => f.endsWith("CHANGELOG.md"))) {
		const path = join(dir, file);
		writeFileSync(
			path,
			`${readFileSync(path, "utf8")
				.replace(/[ \t]+$/gm, "")
				.trimEnd()}\n`,
		);
		git(dir, "add", "--", file);
	}
	if (
		readdirSync(join(dir, ".changeset")).some(
			(f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md",
		)
	)
		throw new Error("Unconsumed changesets");
	recordRelease(dir, plan, date);
	recordCoreVersion(dir, plan);
	git(dir, "add", "--", inventoryPath, installPath);
	if (plan.releases.some(({ name }) => name === "@rolebook/cli"))
		git(dir, "add", "--", mcpManifestPath);
	git(dir, "diff", "--cached", "--check");
	run(dir, ["bun", ".github/scripts/check-manifest-lock.ts"]);
}

/** Runs the checks that the release-record pull request has to pass, on the staged record. */
async function checkRecord(dir: string, sha: string) {
	const staged = (...filter: string[]) =>
		git(dir, "diff", "--cached", "--name-only", "--no-renames", "-z", ...filter)
			.split("\0")
			.filter(Boolean);
	await planner.checkChangesets({
		repoRoot: dir,
		baseSha: sha,
		changedFiles: staged(),
		addedOrModifiedChangesets: staged("--diff-filter=AM"),
		deletedChangesets: staged("--diff-filter=D"),
	});
	run(dir, ["bun", "scripts/docs/release-content.ts"]);
}

async function promoteSkills(tmp: string, source: string, snapshot: Snapshot, save: Save) {
	// A later skills version of the same candidate builds on its own verified merge.
	const base = snapshot.skillsBase ?? snapshot.bundle;
	const dir = clone(tmp, skills, base);
	run(source, ["bun", "run", "--cwd", "skills", "release-check"]);
	run(source, ["bun", "skills/scripts/publish.ts", dir]);
	git(dir, "add", "-A");
	const version = read<{ bundleVersion: string }>(
		join(source, "skills/.release/receipt.json"),
	).bundleVersion;
	if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid skills version");
	const current = JSON.parse(git(dir, "show", "HEAD:.plugin/plugin.json")).version;
	const name = `v${version}`;
	let commit = base;
	if (git(dir, "diff", "--cached", "--name-only")) {
		if (Bun.semver.order(version, current) <= 0)
			throw new Error("Bump skills/manifest.json and the skills guide before release");
		const branch = `release/${name}`;
		const headSha = git(source, "rev-parse", "HEAD");
		let body = `Verified the [agent skills](https://rolebook.dev/docs/agents/skills) against the published npm packages. Source ${headSha}.`;
		const prior = findPull(skills, branch);
		if (!prior && head(skills) !== base)
			throw new Error(`${skills} main moved from the saved skills base ${base}. ${recovery}`);
		if (snapshot.skillsBase) {
			// Tag this candidate's earlier merge before building on it.
			if (!/^\d+\.\d+\.\d+$/.test(current)) throw new Error("Invalid skills version");
			tag(dir, skills, `v${current}`, base);
		}
		const match =
			prior?.state === "MERGED" && prior.mergeCommit
				? /^Verified the \[agent skills\]\(https:\/\/rolebook\.dev\/docs\/agents\/skills\) against the published npm packages\. Source ([0-9a-f]{40})\.$/.exec(
						prior.body.trim(),
					)
				: null;
		if (prior && match?.[1]) {
			const priorSource = requireSha(match[1]);
			try {
				git(source, "merge-base", "--is-ancestor", priorSource, headSha);
				body = prior.body.trim();
			} catch {
				// Keep body anchored to headSha so propose() rejects an unrelated Source SHA.
			}
		}
		commit = await propose(
			dir,
			directTarget(skills),
			base,
			branch,
			`Release Rolebook skills ${name}`,
			body,
		);
		snapshot.skillsBase = commit;
		save();
	} else onMain(dir, skills, commit);
	tag(dir, skills, name, commit, commit, commit === snapshot.bundle);
	return commit;
}

// A pin PR or branch keeps the base saved for its record. Until one exists, a newer website main
// is adopted only if it descends from this candidate's last pin merge, or its starting website
// commit, with the same pin.
function siteBase(dir: string, snapshot: Snapshot, record: string, branch: string, save: Save) {
	if (findPull(website, branch) || gitRead(dir, "ls-remote", ["origin", `refs/heads/${branch}`])) {
		// Candidate files from before saved bases proposed every pin PR from `site`.
		if (snapshot.siteBase === undefined) return snapshot.site;
		if (snapshot.siteRecord === record) return snapshot.siteBase;
		throw new Error(`${branch} exists, but its website base was not saved. ${recovery}`);
	}
	const anchor = snapshot.siteMerge ?? snapshot.site;
	const current = head(website);
	if (current !== anchor) {
		gitRead(dir, "fetch", ["--quiet", "origin", current]);
		try {
			git(dir, "merge-base", "--is-ancestor", anchor, current);
		} catch {
			throw new Error(`${website} main no longer descends from ${anchor}. ${recovery}`);
		}
		if (git(dir, "diff", "--name-only", anchor, current, "--", "rolebook-source.json"))
			throw new Error(
				`The website pin changed after ${anchor}. If this candidate's own pin PR merged, record its merge as siteMerge. ${recovery}`,
			);
	}
	if (snapshot.siteBase !== current || snapshot.siteRecord !== record) {
		snapshot.siteBase = current;
		snapshot.siteRecord = record;
		save();
	}
	return current;
}

async function promoteSite(
	tmp: string,
	source: string,
	snapshot: Snapshot,
	record: string,
	bundle: string,
	save: Save,
) {
	const dir = clone(tmp, website, snapshot.site);
	const branch = `release/docs-${record}`;
	const base = siteBase(dir, snapshot, record, branch, save);
	if (git(dir, "rev-parse", "HEAD") !== base) {
		gitRead(dir, "fetch", ["--quiet", "origin", base]);
		git(dir, "checkout", "--quiet", "--detach", base);
		if (git(dir, "rev-parse", "HEAD") !== base) throw new Error("Wrong checkout");
	}
	const pin = join(dir, "rolebook-source.json");
	const config = read<{ repository: string; ref: string }>(pin);
	if (config.repository !== core) throw new Error("Unexpected website source");
	requireSha(config.ref);
	write(pin, { ...config, ref: record });
	const ci = { CI: "true" };
	run(dir, ["bun", "ci"], ci);
	for (const script of ["check", "test", "build"]) run(dir, ["bun", "run", script], ci);
	const defaultDigest = docsDigest(checkOutput(dir, record));
	// Finish each browser run before the next build replaces its static files.
	run(dir, ["bun", "run", "check:examples"], ci);
	run(dir, ["bun", "run", "playwright", "install", "--only-shell", "chromium"], {
		...ci,
		PLAYWRIGHT_SKIP_BROWSER_GC: "1",
	});
	run(dir, ["bun", "run", "test:e2e", "--workers=3"], ci);
	run(dir, ["bun", "run", "build"], {
		...ci,
		LOCAL_PAGES: "products,cloud",
		LOCAL_BUTTONS: "",
		LOCAL_LINKS: "github",
	});
	const output = checkOutput(dir, record);
	if (defaultDigest !== docsDigest(output))
		throw new Error("Navigation flags changed the generated Markdown or LLM documents");
	run(dir, ["bun", "run", "test:release"], ci);
	onMain(source, core, record);
	onMain(join(tmp, "rolebook-skills"), skills, bundle);
	git(dir, "add", "--", "rolebook-source.json");
	let deploy = base;
	if (config.ref !== record) {
		deploy = await propose(
			dir,
			directTarget(website),
			base,
			branch,
			`Promote Rolebook documentation ${record.slice(0, 12)}`,
			`Pin the [documentation](https://rolebook.dev/docs) and generated agent guides to ${
				record
			}. Verified both navigation configurations, links, Markdown and LLM output.`,
		);
		snapshot.siteMerge = deploy;
		save();
	}
	deploy = onMain(dir, website, deploy);
	const deadline = system.now() + 10 * 60 * 1000;
	let lastError: unknown;
	let verifiedFingerprint: string | undefined;
	while (system.now() < deadline) {
		const result = apiGet<{ statuses: { context: string; state: string }[] }>(
			`repos/${website}/commits/${deploy}/status`,
			{ deadline },
		);
		const state = result.statuses.find((s) => s.context === "Vercel")?.state;
		if (state === "failure" || state === "error") throw new Error("Production deployment failed");
		if (state === "success") {
			try {
				run(dir, ["bun", "scripts/check-discovery.ts", "--live"], ci);
				run(dir, ["bun", "run", "test:release"], { ...ci, BASE_URL: "https://rolebook.dev" });
				const fingerprint = await audit(output, deadline);
				run(source, ["bun", "run", "verify:release-content"]);
				verifiedFingerprint = fingerprint;
				break;
			} catch (error) {
				if ((error as { code?: unknown } | null)?.code === "ENOENT" || isFetchRateLimit(error))
					throw error;
				lastError = error;
				console.warn(String(error));
			}
		}
		await system.delay(20000);
	}
	if (verifiedFingerprint === undefined)
		throw lastError ?? new Error("Production deployment still pending");
	onMain(source, core, record);
	onMain(join(tmp, "rolebook-skills"), skills, bundle);
	unchanged(website, deploy);
	persist(baseline(), { record, deploy, bundle, fingerprint: verifiedFingerprint });
}

function savedMode({ mergeMode = "direct" }: Snapshot, file: string): MergeMode {
	if (mergeMode !== "direct" && mergeMode !== "queue")
		throw new Error(`Invalid saved merge mode in ${file}`);
	return mergeMode;
}

// Everything the promotion will merge through, checked while stopping still costs nothing. The
// skills and website pull requests come after npm publication, too late to find missing access.
async function mergeable(kind: Snapshot["kind"], frozen?: MergeMode) {
	const {
		mode,
		read: state,
		rules = [],
	} = await live({
		repo: core,
		checks: requiredChecks,
	});
	if (frozen && mode !== frozen)
		throw new Error(`${core} changed from ${frozen} to ${mode} merges. Start again.`);
	if (mode === "queue") {
		const problem = unusable(rules, requiredChecks, kind === "publish");
		if (problem) throw new Error(`The merge queue rules of ${core} are not usable: ${problem}`);
		const others = queued(state);
		if (others) throw new Error(`Wait for the merge queue to empty: ${others}`);
		if (hold(core) !== "all")
			throw new Error("Set MERGE_QUEUE_HOLD to all and wait for the merge queue to empty first.");
	}
	for (const repo of [skills, website])
		if ((await live(directTarget(repo))).mode !== "direct")
			throw new Error(`${repo} has a merge queue. Promotions merge there directly.`);
	return mode;
}

// The hold that let `record` land: the candidate and the head that was reviewed and merged.
const recordHold = (dir: string, sha: string, record: string) =>
	`record:${sha}:${requireSha(git(dir, "rev-parse", `${record}^2`))}`;

// Every hold has one owner, so this never changes the variable. The promotion is already complete:
// a failed read must not turn it into an error. `record` is the verified release record of a publish
// run.
function remindHold(dir: string, { sha, kind, mergeMode }: Snapshot, record?: string) {
	if (mergeMode !== "queue") return;
	let value: string | undefined;
	let own: string | undefined;
	try {
		value = hold(core);
		if (record && value?.startsWith("record:")) own = recordHold(dir, sha, record);
	} catch (error) {
		console.warn(`Could not read MERGE_QUEUE_HOLD. Check who owns the hold. ${String(error)}`);
		return;
	}
	// A documentation run never authorizes a record, so it ends on the `all` it started with. A
	// publish run that finds `all` finds someone else's.
	if ((own !== undefined && value === own) || (value === "all" && kind === "docs"))
		console.log("Set MERGE_QUEUE_HOLD to open.");
	else if (value === "all")
		console.log("The queue is held. Reopen it only if no other promotion is active.");
	else if (value?.startsWith("record:"))
		console.log("This hold belongs to another promotion. Leave it.");
	else console.log(`MERGE_QUEUE_HOLD is ${value ?? "unset"}.`);
}

async function start(
	dir: string,
	tmp: string,
	kind: Snapshot["kind"],
	sha: string,
	major: boolean,
	state: string,
) {
	unchanged(core, sha);
	const mergeMode = await mergeable(kind);
	const plan = await status(dir);
	if (plan.refused) throw new Error(`Release deferred: ${plan.refused}`);
	if (kind === "publish") {
		if (
			!readFileSync(join(dir, ".github/workflows/npm-publish.yml"), "utf8").includes(
				`run-name: Publish npm \${{ inputs.expected_sha }} (dry run \${{ inputs.dry_run }})`,
			)
		)
			throw new Error("The selected source does not label live and dry runs");
		const runs = apiGet<{
			workflow_runs: { status: string; head_sha: string; display_title: string }[];
		}>(`repos/${core}/actions/workflows/npm-publish.yml/runs?branch=main&per_page=100`);
		if (
			runs.workflow_runs.some(
				(r) =>
					r.status !== "completed" ||
					(r.head_sha === sha && r.display_title === `Publish npm ${sha} (dry run false)`),
			)
		)
			throw new Error("Release already dispatched. Reconcile or resume it.");
		const env = apiGet<{ protection_rules: { type: string }[] }>(
			`repos/${core}/environments/Release`,
		);
		if (!env.protection_rules.some((r) => r.type === "required_reviewers"))
			throw new Error("Missing Release reviewer gate");
	}

	if (kind === "docs" && plan.releases.length)
		throw new Error(
			"Pending npm changes. Promote a documentation-only revision without pending releases.",
		);
	if (kind === "publish" && !plan.releases.length) throw new Error("No package release planned");
	assertStableVersions(plan.releases);
	if (plan.releases.some((r) => r.type === "major") && !major)
		throw new Error("Review migration guidance and explicitly pass --major");
	const snapshot: Snapshot = {
		sha,
		kind,
		site: head(website),
		bundle: head(skills),
		digest: digest(plan),
		mergeMode,
	};
	await registryBaseline(dir);
	unchanged(core, sha);
	await mergeable(kind, mergeMode);
	const pin = JSON.parse(
		apiGetRaw(
			`repos/${website}/contents/rolebook-source.json?ref=${snapshot.site}`,
			"application/vnd.github.raw+json",
		),
	);
	if (pin.repository !== core) throw new Error("Unexpected website source");
	const from = requireSha(pin.ref);
	git(dir, "merge-base", "--is-ancestor", from, sha);
	scan(dir, git(dir, "log", "--format=%B", "-p", `${from}..${sha}`), "surface");
	const changed = git(dir, "diff", "--name-only", from, sha).split("\n");
	if (
		kind === "docs" &&
		changed.some((path) =>
			/^(src\/|packages\/[^/]+\/(src\/|package\.json)|\.github\/ci\/release-inventory\.json)/.test(
				path,
			),
		)
	)
		throw new Error(
			"Runtime or inventory changed since the website pin. Review the release before promoting.",
		);
	const version = read<{ bundle: { version: string } }>(join(dir, "skills/manifest.json")).bundle
		.version;
	const current = JSON.parse(
		apiGetRaw(
			`repos/${skills}/contents/.plugin/plugin.json?ref=${snapshot.bundle}`,
			"application/vnd.github.raw+json",
		),
	).version;
	if (
		changed.some((path) => /^skills\/(src\/|manifest\.json|public\/|shared\/)/.test(path)) &&
		Bun.semver.order(version, current) <= 0
	)
		throw new Error("Skill inputs changed. Bump the bundle version and update the skills guide.");
	run(dir, ["bun", "run", "verify:docs"]);
	run(dir, ["bun", "run", "verify:skills"]);
	if (kind === "publish") {
		const out = join(tmp, "preview");
		const prepared = await planner.prepareRelease(dir, out);
		if (digest(prepared) !== snapshot.digest) throw new Error("Plan changed");
		scan(dir, readFileSync(join(out, "release.patch"), "utf8"), "surface");
		// Render the GitHub Release before dispatch, while its changesets can still be corrected.
		scanRelease(
			dir,
			await waveRelease(dir, {
				plan: prepared,
				date: new Date().toISOString().slice(0, 10),
				sha,
				releaseRecord: sha,
				runUrl: runLink("1"),
			}),
		);
		await planner.publishRelease({ releaseDir: out, expectedSha: sha, dryRun: true });
		testInstall(tmp, out, sha);
		applyRecord(dir, out, new Date().toISOString().slice(0, 10));
		// After npm publication, a record that CI refuses could not be corrected.
		await checkRecord(dir, sha);
		git(dir, "restore", "--source=HEAD", "--staged", "--worktree", "--", ".");
	}
	console.log("Candidate", snapshot, versions(plan));
	await mergeable(kind, mergeMode);
	unchanged(core, sha);
	unchanged(website, snapshot.site);
	unchanged(skills, snapshot.bundle);
	mkdirSync(state);
	persist(join(state, "candidate.json"), snapshot);
	if (kind === "publish") {
		const url = gh(
			"workflow",
			"run",
			"npm-publish.yml",
			"-R",
			core,
			"--ref",
			"main",
			"-f",
			`expected_sha=${sha}`,
			"-f",
			"dry_run=false",
		);
		const id = /\/actions\/runs\/(\d+)/.exec(url)?.[1];
		if (!id) throw new Error("Dispatch outcome unknown. Use resume to look up this candidate.");
		snapshot.run = id;
		persist(join(state, "candidate.json"), snapshot);
	}
	return snapshot;
}

export async function main(args: string[]) {
	const storage = join(system.home(), ".local/state/rolebook-releases");
	const [cmd, raw, option, ...extra] = args;
	if (cmd === "plan" && args.length === 1) {
		const daily = join(storage, "audit-status.json");
		if (existsSync(daily) && read<{ error: string }>(daily).error)
			console.warn("The latest daily audit failed. Inspect audit-status.json.");
		if (!existsSync(daily) || system.now() - read<{ at: number }>(daily).at > 36 * 3600000)
			console.warn("No recent daily audit. Check the scheduled job.");
		const plan = await status(root);
		if (plan.refused) console.warn(`Release deferred: ${plan.refused}`);
		console.log(
			"Source",
			git(root, "rev-parse", "HEAD"),
			`\n${versions(plan) || "No pending package releases."}`,
			"\nPlan digest",
			digest(plan),
		);
		await registryBaseline(root);
		console.log("Published inventory matches npm.");
		return;
	}
	if (
		!cmd ||
		!["docs", "publish", "resume"].includes(cmd) ||
		!raw ||
		extra.length ||
		(option !== undefined &&
			!(cmd === "publish" && option === "--major") &&
			!(cmd === "resume" && /^\d+$/.test(option)))
	)
		throw new Error("Usage: plan | publish SHA [--major] | docs SHA | resume SHA [run-id]");
	const sha = requireSha(raw);
	const state = join(storage, sha);
	mkdirSync(storage, { recursive: true, mode: 0o700 });
	const lock = join(storage, "active");
	mkdirSync(lock);
	let tmp: string | undefined;
	try {
		tmp = mkdtempSync(join(tmpdir(), "rolebook-promotion-"));
		const file = join(state, "candidate.json");
		if (cmd !== "resume" && existsSync(state))
			throw new Error(`Already started. Use resume ${sha}`);
		assertReviewed(sha);
		const dir = clone(tmp, core, sha);
		git(dir, "merge-base", "--is-ancestor", sha, "origin/main");
		const checkpoint = join(state, checkpointFile);
		if (cmd === "resume" && existsSync(checkpoint)) {
			// Packages, skills and site are already verified. Newer commits no longer matter.
			const saved = read<Snapshot>(file);
			if (option && option !== saved.run) throw new Error("Expected the original run ID");
			const { releaseRecord } = read<WaveRelease>(checkpoint);
			completeWave(dir, checkpoint, sha);
			remindHold(dir, saved, releaseRecord);
			return;
		}
		run(dir, ["bun", "ci"]);
		const save = () => persist(file, snapshot);
		const snapshot =
			cmd === "resume"
				? read<Snapshot>(file)
				: await start(
						dir,
						tmp,
						cmd === "publish" ? "publish" : "docs",
						sha,
						option === "--major",
						state,
					);
		if (snapshot.sha !== sha || !["docs", "publish"].includes(snapshot.kind))
			throw new Error("Wrong candidate");
		const mode = savedMode(snapshot, file);
		for (const saved of [
			snapshot.siteBase,
			snapshot.siteRecord,
			snapshot.siteMerge,
			snapshot.skillsBase,
		])
			if (saved !== undefined && !/^[0-9a-f]{40}$/.test(saved))
				throw new Error(`Invalid saved commit in ${file}`);
		if (snapshot.kind === "docs" && option)
			throw new Error("A documentation promotion has no workflow run ID");
		let record = sha;
		let wave: WaveRelease | undefined;
		if (snapshot.kind === "publish") {
			if (!snapshot.run && cmd === "resume") {
				const id = option ?? lookupRun(sha);
				await identifyRun(id, sha);
				snapshot.run = id;
				save();
			}
			if (!snapshot.run || (cmd === "resume" && option && option !== snapshot.run))
				throw new Error("Expected the original run ID");
			const { dir: artifacts, date } = await approvedRun(
				state,
				tmp,
				snapshot.run,
				sha,
				snapshot.digest,
				{ allowInitialNotFound: cmd === "publish" },
			);
			applyRecord(dir, artifacts, date);
			run(dir, ["bun", "run", "verify:docs"]);
			record = await propose(
				dir,
				sourceTarget(mode),
				sha,
				`release/npm-${sha}`,
				`Record npm release ${sha.slice(0, 12)}`,
				`Record the [verified packages](https://github.com/${core}/actions/runs/${
					snapshot.run
				}) and update the [installation table](docs/site/installation.mdx).`,
			);
			// Resume can move `record` to a newer main commit. The release keeps this one.
			const releaseRecord = record;
			tag(dir, core, waveTag(date, sha), sha, releaseRecord, false, () => {
				if (mode === "queue") assertHeld(core, releaseRecord, recordHold(dir, sha, releaseRecord));
			});
			wave = await waveRelease(dir, {
				plan: read<ReleasePlan>(join(artifacts, "release-plan.json")),
				date,
				sha,
				releaseRecord,
				runUrl: runLink(snapshot.run),
			});
			git(dir, "restore", "--source=HEAD", "--staged", "--worktree", "--", ".");
			git(dir, "checkout", "--quiet", "--detach", record);
		}
		const latest = onMain(dir, core, record);
		if (cmd === "resume" && latest !== record) {
			assertReviewed(latest);
			scan(dir, git(dir, "log", "--format=%B", "-p", `${record}..${latest}`), "surface");
			const changed = git(dir, "diff", "--name-only", record, latest).split("\n").filter(Boolean);
			if (
				changed.some((path) =>
					/^(src\/|packages\/[^/]+\/(src\/|package\.json)|\.github\/ci\/release-inventory\.json|\.changeset\/(?!README\.md$)[^/]+\.md$)/.test(
						path,
					),
				)
			)
				throw new Error(
					"Runtime, changesets or inventory changed after the release record. Review before continuing.",
				);
			git(dir, "checkout", "--quiet", "--detach", latest);
			if (git(dir, "rev-parse", "HEAD") !== latest) throw new Error("Wrong checkout");
			if (changed.some((path) => path === "bun.lock" || path.endsWith("package.json")))
				run(dir, ["bun", "ci"]);
			run(dir, ["bun", "run", "verify:docs"]);
			record = latest;
		}
		const bundle = await promoteSkills(tmp, dir, snapshot, save);
		await promoteSite(tmp, dir, snapshot, record, bundle, save);
		if (wave) persist(checkpoint, wave);
		console.log("Promotion verified", record, bundle);
		if (wave) completeWave(dir, checkpoint, sha);
		remindHold(dir, snapshot, wave?.releaseRecord);
	} finally {
		rmSync(lock, { recursive: true, force: true });
		if (tmp) rmSync(tmp, { recursive: true, force: true });
	}
}
if (import.meta.main) await main(process.argv.slice(2));
