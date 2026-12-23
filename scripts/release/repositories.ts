import { rmSync } from "node:fs";
import { join } from "node:path";
import {
	apiGet,
	commandCaptured,
	gh,
	ghGraphqlRead,
	ghPrRead,
	git,
	gitRead,
	head,
	isAmbiguousMergeError,
	isAmbiguousQueueError,
	isGhNotFound,
	isGhRateLimit,
	isTransientCommandError,
	remote,
	scan,
	system,
} from "./io";
import { core, inventoryPath, isSha, requireSha, website } from "./policy";

const second = 1000;
const minute = 60 * second;
// A full CI run on the release record already takes longer than an hour.
const reviewTime = 135 * minute;
// Longer than the longest check timeout `unusable` accepts, so GitHub gives up first.
const queueTime = 135 * minute;
const maxCheckMinutes = 120;

export type MergeMode = "direct" | "queue";
// Where and how a generated pull request lands. Built from constants, never from user input.
export type Target = {
	repo: string;
	// Frozen when the promotion starts.
	mode: MergeMode;
	// Required check names. Empty for repositories without required checks.
	checks: readonly string[];
	// Whether MERGE_QUEUE_HOLD in `repo` gates this pull request.
	hold: boolean;
};

export function clone(tmp: string, repo: string, sha: string) {
	const dir = join(tmp, repo.slice(repo.indexOf("/") + 1));
	gitRead(tmp, "clone", ["--quiet", "--no-checkout", remote(repo), dir], {
		timeoutMs: 180_000,
		killSignal: "SIGTERM",
		onRetry: () => rmSync(dir, { recursive: true, force: true }),
	});
	if (git(dir, "remote", "get-url", "--push", "--all", "origin") !== remote(repo))
		throw new Error("Unexpected push destination");
	git(dir, "checkout", "--quiet", "--detach", requireSha(sha));
	if (git(dir, "rev-parse", "HEAD") !== sha) throw new Error("Wrong checkout");
	return dir;
}

export function unchanged(repo: string, sha: string, deadline?: number) {
	if (head(repo, deadline) !== sha)
		throw new Error(`${repo} main moved. Review the new base before continuing.`);
}

// A completed stage may have newer, unrelated descendants. Never rewrite a base for a pending PR.
export function onMain(dir: string, repo: string, commit: string) {
	const current = head(repo);
	if (current === commit) return current;
	gitRead(dir, "fetch", ["--quiet", "origin", current]);
	git(dir, "merge-base", "--is-ancestor", requireSha(commit), current);
	const paths =
		repo === core
			? [inventoryPath]
			: repo === website
				? ["rolebook-source.json"]
				: ["skills", ".plugin", "REQUIREMENTS.json"];
	if (git(dir, "diff", "--name-only", commit, current, "--", ...paths))
		throw new Error(`A newer promotion supersedes ${commit}`);
	return current;
}
export function tag(
	dir: string,
	repo: string,
	name: string,
	sha: string,
	expectedMain = sha,
	allowSameTree = false,
	// Runs only when the tag is missing, right before it is created.
	guard?: () => void,
) {
	if (git(dir, "remote", "get-url", "--push", "--all", "origin") !== remote(repo))
		throw new Error("Unexpected tag destination");
	const ref = `refs/tags/${name}`;
	const current = gitRead(dir, "ls-remote", ["origin", ref, `${ref}^{}`]);
	if (current) {
		if (current.split("\n").some((line) => line.startsWith(`${sha}\t`))) return;
		if (allowSameTree) {
			gitRead(dir, "fetch", ["--quiet", "origin", ref]);
			if (git(dir, "rev-parse", "FETCH_HEAD^{tree}") === git(dir, "rev-parse", `${sha}^{tree}`))
				return;
		}
		throw new Error(`Conflicting tag ${name}`);
	}
	guard?.();
	unchanged(repo, expectedMain);
	scan(dir, `${ref}\nRolebook ${name}\n${requireSha(sha)}`);
	git(dir, "tag", "-a", name, sha, "-m", `Rolebook ${name}`);
	git(dir, "push", "origin", ref);
	if (!gitRead(dir, "ls-remote", ["origin", `${ref}^{}`]).startsWith(`${sha}\t`))
		throw new Error(`${repo} tag verification failed`);
}

type Pull = {
	url: string;
	headRefOid: string;
	baseRefOid: string;
	state: string;
	mergeCommit: { oid: string } | null;
	reviewDecision: string;
	mergeStateStatus: string;
	isDraft: boolean;
	headRepositoryOwner: { login: string };
	headRefName: string;
	baseRefName: string;
	title: string;
	body: string;
};
const fields =
	"url,headRefOid,baseRefOid,state,mergeCommit,reviewDecision,mergeStateStatus,isDraft,headRepositoryOwner,headRefName,baseRefName,title,body";
export function ready(pr: Pick<Pull, "state" | "isDraft" | "reviewDecision" | "mergeStateStatus">) {
	return (
		pr.state === "OPEN" &&
		!pr.isDraft &&
		["", "APPROVED"].includes(pr.reviewDecision) &&
		pr.mergeStateStatus === "CLEAN"
	);
}
type Discussion = {
	author: { login: string };
	reviewThreads: { nodes: { isResolved: boolean }[]; pageInfo: { hasNextPage: boolean } };
	latestReviews: {
		nodes: { state: string; author: { login: string }; commit: { oid: string } | null }[];
		pageInfo: { hasNextPage: boolean };
	};
};
export function reviewed(d: Discussion, sha: string, required: boolean) {
	if (
		d.reviewThreads.pageInfo.hasNextPage ||
		d.latestReviews.pageInfo.hasNextPage ||
		d.reviewThreads.nodes.some((t) => !t.isResolved)
	)
		return false;
	const verdicts = d.latestReviews.nodes.filter(
		(r) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED",
	);
	if (!required && !verdicts.length) return true;
	return (
		verdicts.length > 0 &&
		verdicts.every(
			(r) => r.state === "APPROVED" && r.commit?.oid === sha && r.author.login !== d.author.login,
		)
	);
}
function discussion(repo: string, url: string, deadline?: number): Discussion {
	const query =
		'query($name:String!,$number:Int!){repository(owner:"rolebook-authz",name:$name){pullRequest(number:$number){author{login} reviewThreads(first:100){nodes{isResolved} pageInfo{hasNextPage}} latestReviews(first:100){nodes{state author{login} commit{oid}} pageInfo{hasNextPage}}}}}';
	return ghGraphqlRead<{ data: { repository: { pullRequest: Discussion } } }>(
		query,
		["-f", `name=${repo.split("/")[1]}`, "-F", `number=${url.split("/").at(-1)}`],
		{ deadline },
	).data.repository.pullRequest;
}
export function findPull(repo: string, branch: string): Pull | undefined {
	const rows: Pull[] = JSON.parse(
		ghPrRead("list", [
			"-R",
			repo,
			"--head",
			branch,
			"--base",
			"main",
			"--state",
			"all",
			"--json",
			fields,
		]),
	);
	if (rows.length > 1) throw new Error(`Ambiguous release branch ${branch}`);
	return rows[0];
}

const holdVariable = "MERGE_QUEUE_HOLD";
// The release owner's variable. This command reads it and never changes it.
export function hold(repo: string, deadline?: number): string | undefined {
	try {
		return apiGet<{ value: string }>(`repos/${repo}/actions/variables/${holdVariable}`, {
			deadline,
		}).value;
	} catch (error) {
		if (isGhNotFound(error)) return undefined;
		throw error;
	}
}
const holdCommand = (repo: string, value: string) =>
	`gh variable set ${holdVariable} --body ${value} -R ${repo}`;

type Rule = {
	type: string;
	parameters?: {
		merge_method?: string;
		grouping_strategy?: string;
		max_entries_to_build?: number;
		check_response_timeout_minutes?: number;
		required_status_checks?: { context: string }[];
	};
};
// GitHub refuses this endpoint for a private repository on the Free plan, so it is read only for a
// repository with required checks.
function rules(repo: string, deadline?: number) {
	const pages = apiGet<Rule[][]>(`repos/${repo}/rules/branches/main?per_page=100`, {
		paginate: true,
		deadline,
	});
	if (!Array.isArray(pages) || !pages.every(Array.isArray))
		throw new Error(`Unexpected branch rules for ${repo}`);
	return pages.flat();
}
const queueRules = (found: readonly Rule[]) => found.filter((r) => r.type === "merge_queue");

// Why a release record cannot safely land through these rules.
export function unusable(found: readonly Rule[], checks: readonly string[], build: boolean) {
	const [rule, ...more] = queueRules(found);
	if (!rule || more.length) return "expected exactly one merge queue rule";
	const { merge_method, grouping_strategy, max_entries_to_build, check_response_timeout_minutes } =
		rule.parameters ?? {};
	if (merge_method !== "MERGE") return "the merge method is not MERGE";
	if (grouping_strategy !== "ALLGREEN") return "the grouping strategy is not ALLGREEN";
	if (!((check_response_timeout_minutes ?? Number.NaN) <= maxCheckMinutes))
		return `the check timeout is over ${maxCheckMinutes} minutes`;
	const required = found.flatMap((r) => r.parameters?.required_status_checks ?? []);
	const missing = checks.filter((name) => !required.some((c) => c.context === name));
	if (missing.length) return `required checks are missing: ${missing.join(", ")}`;
	if (build && !((max_entries_to_build ?? 0) >= 1)) return "build concurrency is 0";
	return undefined;
}

type Commit = { oid: string };
type Entry = {
	id: string;
	position: number;
	state: string;
	enqueuedAt: string;
	enqueuer: { login: string } | null;
	baseCommit: Commit | null;
	headCommit: (Commit & { tree: Commit; parents: { nodes: Commit[] } }) | null;
};
type QueuePull = Omit<Pull, "reviewDecision" | "headRepositoryOwner" | "baseRefOid"> & {
	id: string;
	reviewDecision: string | null;
	isCrossRepository: boolean;
	repository: { nameWithOwner: string };
	isMergeQueueEnabled: boolean;
	isInMergeQueue: boolean;
	autoMergeRequest: { enabledAt: string } | null;
	mergeQueueEntry: Entry | null;
	timelineItems: { nodes: { createdAt: string; reason: string | null }[] };
};
type QueueRead = {
	nameWithOwner: string;
	mergeQueue: {
		entries: {
			totalCount: number;
			nodes: ({
				id: string;
				position: number;
				enqueuedAt?: string;
				pullRequest: { url: string } | null;
			} | null)[];
		};
	} | null;
	pullRequest?: QueuePull | null;
};
const listedEntries = 5;
// One query, so the pull request and the queue are never read at different moments.
const queueQuery = `query($owner:String!,$name:String!,$number:Int!,$pull:Boolean!){repository(owner:$owner,name:$name){
nameWithOwner
mergeQueue(branch:"main"){entries(first:${listedEntries}){totalCount nodes{id position enqueuedAt pullRequest{id url}}}}
pullRequest(number:$number)@include(if:$pull){
id url title body state isDraft reviewDecision mergeStateStatus isCrossRepository repository{nameWithOwner}
headRefOid headRefName baseRefName mergeCommit{oid}
isMergeQueueEnabled isInMergeQueue autoMergeRequest{enabledAt}
mergeQueueEntry{id position state enqueuedAt enqueuer{login} baseCommit{oid} headCommit{oid tree{oid} parents(first:3){nodes{oid}}}}
timelineItems(last:1,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{createdAt reason}}}
}}}`;
function queue(repo: string, number?: number, deadline?: number) {
	const [owner, name] = repo.split("/");
	return ghGraphqlRead<{ data: { repository: QueueRead | null } }>(
		queueQuery,
		[
			"-f",
			`owner=${owner}`,
			"-f",
			`name=${name}`,
			"-F",
			`number=${number ?? 0}`,
			"-F",
			`pull=${number !== undefined}`,
		],
		{ deadline },
	).data.repository;
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const isTime = (value: unknown): value is string =>
	isText(value) && !Number.isNaN(Date.parse(value));
const isOid = (commit: Commit | null | undefined) => isSha(commit?.oid);
const isEntry = (entry: Entry) =>
	isText(entry.id) &&
	Number.isInteger(entry.position) &&
	entry.position >= 1 &&
	isText(entry.state) &&
	isTime(entry.enqueuedAt) &&
	(entry.baseCommit === null || isOid(entry.baseCommit)) &&
	(entry.headCommit === null ||
		(isOid(entry.headCommit) &&
			isOid(entry.headCommit.tree) &&
			Array.isArray(entry.headCommit.parents?.nodes) &&
			entry.headCommit.parents.nodes.every(isOid)));
// The fields that identify a pull request and its review, whatever its state.
const isPull = (pr: QueuePull) =>
	[pr.id, pr.url, pr.title, pr.headRefName, pr.baseRefName, pr.mergeStateStatus].every(isText) &&
	isSha(pr.headRefOid) &&
	typeof pr.body === "string" &&
	typeof pr.isDraft === "boolean" &&
	(pr.reviewDecision === null || typeof pr.reviewDecision === "string") &&
	(pr.mergeCommit === null || isOid(pr.mergeCommit));

// Why a response proves neither mode. GitHub can answer in the middle of a change, and a missing
// field must never read as "no merge queue". A closed or merged pull request needs no live mode.
function unclear(
	read: QueueRead | null,
	repo: string,
	wantPull: boolean,
	found?: readonly Rule[],
): string | undefined {
	if (read?.nameWithOwner !== repo) return "the repository is missing from the response";
	const { mergeQueue, pullRequest: pr } = read;
	if (wantPull) {
		if (!pr || !["OPEN", "CLOSED", "MERGED"].includes(pr.state))
			return "the pull request is missing from the response";
		if (!isPull(pr)) return "the pull request is incomplete";
		if (pr.state !== "OPEN") return undefined;
	}
	const entries = mergeQueue?.entries;
	if (
		mergeQueue !== null &&
		!(Number.isInteger(entries?.totalCount) && Array.isArray(entries?.nodes))
	)
		return "the merge queue is missing from the response";
	const enabled = mergeQueue !== null;
	const count = found && queueRules(found).length;
	if (count !== undefined && count !== Number(enabled))
		return `found ${count} merge queue rules and ${enabled ? "a" : "no"} merge queue`;
	if (!pr) return undefined;
	const { mergeQueueEntry: entry } = pr;
	if (
		entry === undefined ||
		(entry !== null && !isEntry(entry)) ||
		pr.autoMergeRequest === undefined ||
		!Array.isArray(pr.timelineItems?.nodes) ||
		!pr.timelineItems.nodes.every(
			(event) =>
				isTime(event?.createdAt) && (event.reason === null || typeof event.reason === "string"),
		)
	)
		return "the pull request is incomplete";
	if (pr.isMergeQueueEnabled !== enabled || pr.isInMergeQueue !== (entry !== null))
		return "the pull request and the merge queue disagree";
	if (entry && !entries) return "the pull request is queued without a merge queue";
	if (!entry || !entries) return undefined;
	const own = entries.nodes.find((n) => n?.pullRequest?.url === pr.url);
	const byId = entries.nodes.find((n) => n?.id === entry.id);
	const listed = own != null && own === byId && own.position === entry.position;
	// Only an entry behind a full page of others can be missing from the list.
	const beyond =
		!own &&
		!byId &&
		entries.nodes.length === listedEntries &&
		entries.totalCount > listedEntries &&
		entry.position > listedEntries;
	return entry.position <= entries.totalCount && (listed || beyond)
		? undefined
		: "the pull request and the merge queue entries disagree";
}

export type Live = { mode: MergeMode; read: QueueRead; rules: readonly Rule[] | undefined };
// The live merge mode of `main`, with the pull request read in the same response.
export async function live(
	{ repo, checks }: Pick<Target, "repo" | "checks">,
	number?: number,
	deadline = Number.POSITIVE_INFINITY,
): Promise<Live> {
	const clock = Math.min(deadline, system.now() + minute);
	for (;;) {
		const read = queue(repo, number, clock);
		const open = number === undefined || read?.pullRequest?.state === "OPEN";
		const found = checks.length && open ? rules(repo, clock) : undefined;
		const problem = unclear(read, repo, number !== undefined, found);
		if (read && !problem) return { mode: read.mergeQueue ? "queue" : "direct", read, rules: found };
		if (clock - system.now() <= 5 * second)
			throw new Error(`Cannot tell how ${repo} merges: ${problem}. Review it before continuing.`);
		await system.delay(5 * second);
	}
}

// Links of the queued pull requests, except the one at `own`. Empty when nothing else is queued.
export function queued({ mergeQueue }: QueueRead, own?: string) {
	const { totalCount = 0, nodes = [] } = mergeQueue?.entries ?? {};
	const urls = nodes.map((n) => n?.pullRequest?.url ?? "an unknown pull request");
	const others = urls.filter((url) => url !== own);
	const hidden = totalCount - nodes.length;
	return [...others, ...(hidden > 0 ? [`${hidden} more`] : [])].join(", ");
}

// Nothing may follow the record before its tag exists. The check and the push are separate, so the
// hold has to stay until the promotion ends.
export function assertHeld(repo: string, record: string, pair: string) {
	if (head(repo) !== record)
		throw new Error(
			`${repo} main moved past the release record ${record} before its tag. See Moved base after publication in docs/RELEASING.md.`,
		);
	const read = queue(repo);
	const problem = unclear(read, repo, false);
	if (!read || problem) throw new Error(`Cannot read the merge queue of ${repo}: ${problem}`);
	const fixes: string[] = [];
	const others = queued(read);
	if (others) fixes.push(`Remove ${others} from the merge queue.`);
	if (hold(repo) !== pair) fixes.push(`Restore the hold with ${holdCommand(repo, pair)}`);
	if (fixes.length)
		throw new Error(`The release tag is not created yet. ${fixes.join(" ")}\nThen resume.`);
}

type Proposal = {
	dir: string;
	target: Target;
	base: string;
	branch: string;
	title: string;
	body: string;
	commit: string;
	tree: string;
	url: string;
	number: number;
	// The hold value that lets only this commit through.
	pair: string;
	// The pull request ID, pinned on first sight.
	id?: string;
	said: Set<string>;
};
function sayOnce({ said }: Proposal, text: string) {
	if (said.has(text)) return;
	said.add(text);
	console.log(text);
}

function checksPass({ target: { checks }, url }: Proposal, deadline: number) {
	if (!checks.length) return true;
	const rows: { name: string; bucket: string }[] = JSON.parse(
		ghPrRead("checks", [url, "--required", "--json", "name,bucket"], { deadline }),
	);
	return checks.every((name) => {
		const own = rows.filter((c) => c.name === name);
		return own.length > 0 && own.every((c) => c.bucket === "pass");
	});
}

function assertUnarmed(
	{ url }: Proposal,
	{ autoMergeRequest, mergeQueueEntry }: QueuePull,
	submitted = false,
) {
	if (autoMergeRequest)
		throw new Error(
			`Auto-merge is enabled at ${url}. Disable it (gh pr merge --disable-auto) and resume.${
				mergeQueueEntry
					? " It is also queued and may still merge. Keep the hold."
					: submitted
						? " It may still merge. Keep the hold."
						: ""
			}`,
		);
}

// Verifies the merge on its own clock, however late the merge was first seen.
function landed({ dir, target, base, commit, tree }: Proposal, mergeCommit: string) {
	const merged = requireSha(mergeCommit);
	gitRead(dir, "fetch", ["--quiet", "origin", merged], { deadline: system.now() + 3 * minute });
	if (git(dir, "rev-parse", `${merged}^{tree}`) !== tree)
		throw new Error("Unexpected merged content");
	// GitHub's base of a queued pull request is not the commit it merged onto. Its parents are.
	if (
		target.mode === "queue" &&
		git(dir, "show", "-s", "--format=%P", merged) !== `${base} ${commit}`
	)
		throw new Error(`Unexpected parents of the merge commit ${merged}`);
	onMain(dir, target.repo, merged);
	return merged;
}

const modeChanged = ({ target: { repo, mode } }: Proposal) =>
	`${repo} no longer merges in ${mode} mode, which this promotion started with`;

async function mergeDirectly(p: Proposal) {
	const { target, base, branch, title, body, commit, url } = p;
	const { repo } = target;
	const review = system.now() + reviewTime;
	let mergeSubmitted = false;
	let mergeDeadline = 0;
	let mergeError: unknown;
	const mergeTimeoutError = (cause?: unknown) =>
		mergeError ??
		new Error(
			`Merge confirmation timed out at ${url}. Resume after verifying merge state.`,
			cause === undefined ? undefined : { cause },
		);
	const confirm = <T>(read: () => T) => {
		try {
			return read();
		} catch (error) {
			if (mergeSubmitted && isTransientCommandError("gh", error)) throw mergeTimeoutError(error);
			throw error;
		}
	};
	while (mergeSubmitted || system.now() < review) {
		if (mergeSubmitted && mergeDeadline <= system.now()) throw mergeTimeoutError();
		const deadline = mergeSubmitted ? mergeDeadline : review;
		const pr: Pull = JSON.parse(
			confirm(() => ghPrRead("view", [url, "--json", fields], { deadline })),
		);
		if (
			pr.headRefOid !== commit ||
			(!(mergeSubmitted && pr.state === "OPEN") && pr.baseRefOid !== base) ||
			pr.baseRefName !== "main" ||
			pr.headRefName !== branch ||
			pr.headRepositoryOwner.login !== "rolebook-authz" ||
			pr.title !== title ||
			pr.body.trim() !== body.trim()
		)
			throw new Error(`Promotion PR changed. Review ${url}`);
		if (pr.state === "MERGED") {
			if (pr.mergeCommit) return landed(p, pr.mergeCommit.oid);
			if (!mergeSubmitted) throw new Error(`Review required at ${url}`);
		}
		if (mergeSubmitted) {
			if (pr.state === "CLOSED") throw mergeError ?? new Error(`Review required at ${url}`);
			if (pr.state === "OPEN") {
				const read = confirm(() => queue(repo, p.number, deadline));
				const own = read?.pullRequest;
				const signs = [
					(read?.mergeQueue || own?.isMergeQueueEnabled) && "a merge queue",
					(own?.mergeQueueEntry || own?.isInMergeQueue) && "a queue entry",
					own?.autoMergeRequest && "an auto-merge request",
				].filter(Boolean);
				if (signs.length)
					throw new Error(
						`Expected a direct merge but found ${signs.join(" and ")} at ${url}. It may still merge. Review it before resuming.`,
						{ cause: mergeError },
					);
			}
			const remaining = mergeDeadline - system.now();
			if (remaining > 0) await system.delay(Math.min(5000, remaining));
			continue;
		}
		if (
			pr.state !== "OPEN" ||
			pr.isDraft ||
			pr.reviewDecision === "CHANGES_REQUESTED" ||
			["DIRTY", "BEHIND"].includes(pr.mergeStateStatus)
		)
			throw new Error(`Review required at ${url}`);
		const now = await live(target, p.number, review);
		const own = now.read.pullRequest;
		// Someone may have merged it since the first read. The next one shows that.
		if (own?.state === "OPEN") {
			assertUnarmed(p, own);
			if (now.mode !== "direct") throw new Error(`${modeChanged(p)}. Review ${url}`);
			if (
				ready(pr) &&
				reviewed(discussion(repo, url, review), commit, pr.reviewDecision === "APPROVED")
			) {
				if (!checksPass(p, review)) throw new Error("Required checks missing");
				unchanged(repo, base, review);
				try {
					commandCaptured(
						process.cwd(),
						"gh",
						["pr", "merge", url, "--merge", "--match-head-commit", commit],
						{ timeoutMs: 60_000 },
					);
					mergeDeadline = system.now() + 3 * minute;
				} catch (error) {
					if (!isAmbiguousMergeError(error)) throw error;
					mergeError = error;
					mergeDeadline = system.now() + minute;
				}
				mergeSubmitted = true;
				continue;
			}
		}
		await system.delay(Math.min(20 * second, Math.max(0, review - system.now())));
	}
	throw new Error(`Review or checks still pending. Resume after resolving ${url}`);
}

// The pull request of this response, once it is still exactly the one that was proposed.
function identify(p: Proposal, { pullRequest: pr }: QueueRead): QueuePull {
	if (
		!pr ||
		(p.id !== undefined && pr.id !== p.id) ||
		pr.url !== p.url ||
		pr.repository?.nameWithOwner !== p.target.repo ||
		pr.isCrossRepository !== false ||
		pr.headRefOid !== p.commit ||
		pr.headRefName !== p.branch ||
		pr.baseRefName !== "main" ||
		pr.title !== p.title ||
		pr.body.trim() !== p.body.trim()
	)
		throw new Error(
			// It may no longer be this record, so never remove it automatically.
			pr?.mergeQueueEntry
				? `The queued promotion PR changed. Remove ${p.url} from the merge queue by hand and keep the hold.`
				: `Promotion PR changed. Review ${p.url}`,
		);
	p.id = pr.id;
	return pr;
}

type Blocker = { reason: string; wait: boolean; moved?: boolean } | undefined;
// What still keeps the record from being queued, or an existing entry from being adopted.
function blocker(p: Proposal, now: Live, pr: QueuePull, deadline: number): Blocker {
	const { target, base, commit, url } = p;
	const { repo } = target;
	const entry = pr.mergeQueueEntry;
	const wait = (reason: string) => ({ reason, wait: true });
	const refuse = (reason: string) => ({ reason, wait: false });
	const decision = pr.reviewDecision ?? "";
	if (now.mode !== "queue") return refuse(modeChanged(p));
	const problem = target.checks.length
		? unusable(now.rules ?? rules(repo, deadline), target.checks, true)
		: undefined;
	if (problem) return refuse(`the merge queue rules changed: ${problem}`);
	if (
		pr.isDraft ||
		decision === "CHANGES_REQUESTED" ||
		// GitHub reports other merge states for a pull request that is already queued.
		(!entry && ["DIRTY", "BEHIND"].includes(pr.mergeStateStatus))
	)
		return refuse("review required");
	if (target.hold) {
		const value = hold(repo, deadline);
		if (value === "all")
			return wait(
				`${holdVariable} is all. Review the record, then run ${holdCommand(repo, p.pair)}`,
			);
		if (value !== p.pair)
			return refuse(
				`${holdVariable} is ${value ?? "unset"}, so it does not protect this promotion. Run ${holdCommand(repo, p.pair)}`,
			);
	}
	if (
		(!entry && pr.mergeStateStatus !== "CLEAN") ||
		!["", "APPROVED"].includes(decision) ||
		!reviewed(discussion(repo, url, deadline), commit, decision === "APPROVED")
	)
		return wait("review or checks are pending");
	if (!checksPass(p, deadline)) return refuse("required checks missing");
	const others = queued(now.read, entry ? url : undefined);
	if (others) return wait(`the merge queue also has ${others}`);
	if (head(repo, deadline) !== base)
		return {
			...refuse(
				`${repo} main moved from ${base}. See Moved base after publication in docs/RELEASING.md`,
			),
			moved: true,
		};
	return undefined;
}

async function mergeThroughQueue(p: Proposal): Promise<string> {
	const review = system.now() + reviewTime;
	while (system.now() < review) {
		const now = await live(p.target, p.number, review);
		const pr = identify(p, now.read);
		// Already merged, or queued by an earlier run or by someone else.
		if (pr.state !== "OPEN" || pr.mergeQueueEntry)
			return watch(p, now, undefined, system.now() + queueTime);
		assertUnarmed(p, pr);
		const blocked = blocker(p, now, pr, review);
		if (!blocked) return enqueue(p, pr);
		if (!blocked.wait) throw new Error(`Cannot queue ${p.url}: ${blocked.reason}`);
		sayOnce(p, `Waiting to queue ${p.url}: ${blocked.reason}`);
		await system.delay(Math.min(20 * second, Math.max(0, review - system.now())));
	}
	throw new Error(`Review, checks or the hold still pending. Resume after resolving ${p.url}`);
}

const queueMutation = (query: string, id: string, ...more: string[]) =>
	commandCaptured(
		process.cwd(),
		"gh",
		["api", "graphql", "-f", `query=${query}`, "-f", `id=${id}`, ...more],
		{ timeoutMs: 60_000 },
	);

// Submits once. Whatever GitHub answers, only fresh reads decide what happened.
async function enqueue(p: Proposal, pr: QueuePull) {
	let cause: unknown;
	// The entry this call created. Unknown after an unclear answer, so any entry must be adopted.
	let submitted: string | undefined;
	// Any entry ID returned, even without a valid timestamp, so removal checks still see it.
	let entryId: string | undefined;
	let since = pr.timelineItems.nodes[0]?.createdAt;
	try {
		const answer = JSON.parse(
			queueMutation(
				"mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id enqueuedAt}}}",
				pr.id,
				"-f",
				`head=${p.commit}`,
			),
		);
		const entry = answer?.data?.enqueuePullRequest?.mergeQueueEntry;
		if (isText(entry?.id)) entryId = entry.id;
		if (isTime(entry?.enqueuedAt)) since = entry.enqueuedAt;
		if (entryId && isTime(entry?.enqueuedAt)) submitted = entryId;
		else cause = new Error("GitHub did not return the queue entry");
	} catch (error) {
		// An empty or cut off response is as unclear as a lost one.
		if (!(error instanceof SyntaxError) && !isAmbiguousQueueError(error)) throw error;
		cause = error;
	}
	const clock = system.now() + queueTime;
	const outcome = await reconcile(p, since, { cause, entryId });
	return "queued" in outcome ? watch(p, outcome.queued, submitted, clock) : finish(p, outcome);
}

type Outcome = { merged: string } | { removed: string } | { queued: Live };
type ReconcileState = {
	seen: Set<string>;
	unanchored: Set<string>;
	after: number;
};

function recordEntry(id: unknown, enqueuedAt: unknown, state: ReconcileState) {
	const hasId = isText(id);
	const known = hasId && state.seen.has(id);
	if (hasId) state.seen.add(id);
	if (isTime(enqueuedAt)) {
		if (hasId) state.unanchored.delete(id);
		state.after = Math.max(state.after, Date.parse(enqueuedAt));
	} else if (!known) state.unanchored.add(hasId ? id : "");
}

// Records every valid entry ID and removal-event lower bound seen for this proposal, even on reads
// that are too inconsistent to establish an outcome. Strictly monotonic and fail-closed.
function remember(p: Proposal, read: QueueRead | null, state: ReconcileState) {
	if (read?.nameWithOwner !== p.target.repo) return;
	let queued = false;
	const nodes = read.mergeQueue?.entries?.nodes;
	if (Array.isArray(nodes)) {
		for (const node of nodes) {
			if (
				!node ||
				(node.pullRequest?.url !== p.url && !(isText(node.id) && state.seen.has(node.id)))
			)
				continue;
			queued = true;
			recordEntry(node.id, node.enqueuedAt, state);
		}
	}
	const pr = read.pullRequest;
	if (
		pr &&
		(p.id === undefined || pr.id === p.id) &&
		pr.url === p.url &&
		pr.repository?.nameWithOwner === p.target.repo &&
		pr.isCrossRepository === false &&
		pr.headRefOid === p.commit
	) {
		if (pr.mergeQueueEntry) {
			queued = true;
			recordEntry(pr.mergeQueueEntry.id, pr.mergeQueueEntry.enqueuedAt, state);
		}
		const event = Array.isArray(pr.timelineItems?.nodes) ? pr.timelineItems.nodes[0] : undefined;
		if (queued && isTime(event?.createdAt))
			state.after = Math.max(state.after, Date.parse(event.createdAt));
	}
}

// What one read proves about the record, or undefined. `state.after` is GitHub's time of the
// latest known entry, or of a removal event already visible before or while it was queued.
// A missing entry alone proves nothing, and GitHub records `merged` shortly before the merge.
function outcomeOf({ url }: Proposal, now: Live, state: ReconcileState): Outcome | undefined {
	const pr = now.read.pullRequest;
	if (pr?.state === "CLOSED")
		throw new Error(`${url} was closed without merging. Keep the hold and review it.`);
	if (pr?.state === "MERGED") return pr.mergeCommit ? { merged: pr.mergeCommit.oid } : undefined;
	if (pr?.mergeQueueEntry) return { queued: now };
	// The queue still lists a seen entry or the pull request, so it has not left.
	if (
		now.read.mergeQueue?.entries.nodes.some(
			(n) => n?.pullRequest?.url === url || (isText(n?.id) && state.seen.has(n.id)),
		)
	)
		return undefined;
	if (state.unanchored.size > 0) return undefined;
	const event = pr?.timelineItems.nodes[0];
	return event && event.reason !== "merged" && Date.parse(event.createdAt) > state.after
		? { removed: event.reason || "no reason given" }
		: undefined;
}

// Reads until the outcome is known, for at most a minute of its own. Nothing is submitted here.
// A rate limit outlasts that minute, so it ends the reads at once.
async function reconcile(
	p: Proposal,
	since: string | undefined,
	options: {
		first?: Live;
		cause?: unknown;
		leaving?: boolean;
		entryId?: string | undefined;
	} = {},
): Promise<Outcome> {
	const { repo } = p.target;
	const clock = system.now() + minute;
	let { first: now, cause } = options;
	const state: ReconcileState = {
		seen: new Set(options.entryId ? [options.entryId] : []),
		unanchored: new Set(),
		after: since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since),
	};
	do {
		try {
			const read = now?.read ?? queue(repo, p.number, clock);
			remember(p, read, state);
			const problem = unclear(read, repo, true);
			if (!read || problem) throw new Error(problem);
			now ??= { mode: read.mergeQueue ? "queue" : "direct", read, rules: undefined };
		} catch (error) {
			cause = error;
			if (isGhRateLimit(error)) break;
		}
		if (now) {
			const pr = identify(p, now.read);
			if (pr.state === "OPEN" && !pr.mergeQueueEntry) assertUnarmed(p, pr, true);
			const outcome = outcomeOf(p, now, state);
			if (outcome && !(options.leaving && "queued" in outcome)) return outcome;
		}
		now = undefined;
		await system.delay(Math.min(5 * second, Math.max(0, clock - system.now())));
	} while (system.now() < clock);
	throw new Error(
		options.leaving
			? `Remove ${p.url} from the merge queue now. Keep the hold.`
			: `Queue outcome unknown for ${p.url}. It may still merge. Keep the hold.`,
		{ cause },
	);
}
function finish(p: Proposal, outcome: Exclude<Outcome, { queued: Live }>) {
	if ("merged" in outcome) return landed(p, outcome.merged);
	throw new Error(
		`The merge queue removed ${p.url} (${outcome.removed}). Keep the hold, fix the cause and resume.`,
	);
}

// Why an entry would land something other than the record directly on its base.
function misplaced({ base, commit, tree }: Proposal, entry: Entry, verified?: string) {
	const { position, baseCommit, headCommit: group } = entry;
	if (position !== 1) return `it is at position ${position}`;
	if (baseCommit && baseCommit.oid !== base) return `it builds on ${baseCommit.oid}, not ${base}`;
	if (!group || group.oid === verified) return undefined;
	if (group.parents.nodes.map((c) => c.oid).join(" ") !== `${base} ${commit}`)
		return `the queue commit ${group.oid} has other parents`;
	// Equal tree IDs prove equal content, so the temporary commit is never fetched.
	return group.tree.oid === tree ? undefined : `the queue commit ${group.oid} has other content`;
}

async function remove(p: Proposal, id: string, entry: Entry, why: string) {
	console.log(`Removing ${p.url} from the merge queue: ${why}`);
	let cause: unknown;
	try {
		queueMutation("mutation($id:ID!){dequeuePullRequest(input:{id:$id}){mergeQueueEntry{id}}}", id);
	} catch (error) {
		cause = error;
	}
	const outcome = await reconcile(p, entry.enqueuedAt, { cause, leaving: true, entryId: entry.id });
	if ("merged" in outcome) return landed(p, outcome.merged);
	throw new Error(
		`Removed ${p.url} from the merge queue: ${why}. Keep the hold, fix the cause and resume.`,
		{ cause },
	);
}

// Follows the entry until the record merges. Stopping would leave a live entry unwatched, so
// anything that does not change what lands is only reported. `submitted` is the ID of the entry this
// run created. Every other entry has to be adopted.
async function watch(
	p: Proposal,
	first: Live,
	submitted: string | undefined,
	clock: number,
): Promise<string> {
	const { target, url } = p;
	const stillQueued = `Still queued at ${url}. It may still merge. Keep the hold and resume.`;
	const known = async <T>(read: () => T | Promise<T>) => {
		try {
			return await read();
		} catch (cause) {
			throw new Error(
				system.now() >= clock
					? stillQueued
					: `Queue state unknown at ${url}. It may still merge. Keep the hold and resume.`,
				{ cause },
			);
		}
	};
	let now = first;
	let pinned: Entry | undefined;
	let verified: string | undefined;
	let idleSince: number | undefined;
	for (;;) {
		const pr = identify(p, now.read);
		const entry = pr.mergeQueueEntry;
		if (pr.state !== "OPEN" || !entry) {
			const outcome = await reconcile(p, pinned?.enqueuedAt, {
				first: now,
				entryId: pinned?.id ?? submitted,
			});
			if (!("queued" in outcome)) return finish(p, outcome);
			now = outcome.queued;
			continue;
		}
		const why = misplaced(p, entry, verified);
		if (why) return remove(p, pr.id, entry, why);
		verified = entry.headCommit?.oid;
		assertUnarmed(p, pr);
		if (entry.id !== pinned?.id) {
			if (pinned || entry.id !== submitted) {
				const current = now;
				const blocked = await known(() => blocker(p, current, pr, clock));
				if (blocked?.moved) {
					// The record itself may have moved `main` since it was read.
					const cause = new Error(blocked.reason);
					const outcome = await reconcile(p, entry.enqueuedAt, { cause, entryId: entry.id });
					if (!("queued" in outcome)) return finish(p, outcome);
				}
				if (blocked)
					throw new Error(
						`Cannot adopt the queued ${url}: ${blocked.reason}\nIt may still merge. Keep the hold, fix this and resume.`,
					);
				console.log(`Following ${url}, queued by ${entry.enqueuer?.login ?? "an unknown user"}`);
			}
			pinned = entry;
		}
		if (entry.headCommit) idleSince = undefined;
		else {
			idleSince ??= system.now();
			if (system.now() - idleSince >= 10 * minute)
				throw new Error(`${url} is queued but not building. It may still merge. Keep the hold.`);
		}
		if (entry.state === "UNMERGEABLE")
			sayOnce(p, `GitHub reports ${url} as unmergeable. Waiting for the merge queue to decide.`);
		const others = queued(now.read, url);
		if (others) sayOnce(p, `Remove ${others} from the merge queue. Only the record may be queued.`);
		if (target.hold && (await known(() => hold(target.repo, clock))) !== p.pair)
			sayOnce(p, `${holdVariable} changed. Run ${holdCommand(target.repo, p.pair)}`);
		await system.delay(Math.min(20 * second, Math.max(0, clock - system.now())));
		// Fails with `stillQueued` once the clock has ended.
		now = await known(() => live({ repo: target.repo, checks: [] }, p.number, clock));
	}
}

// Only generated files from a clean, disposable clone may enter a promotion.
export async function propose(
	dir: string,
	target: Target,
	base: string,
	branch: string,
	title: string,
	body: string,
) {
	const { repo } = target;
	const ref = `refs/heads/${branch}`;
	const tree = git(dir, "write-tree");
	const prior = findPull(repo, branch);
	let commit: string;
	let url: string;
	const existing = gitRead(dir, "ls-remote", ["origin", ref]).split("\t")[0];
	if (prior || existing) {
		commit = requireSha(prior?.headRefOid ?? existing ?? "");
		gitRead(dir, "fetch", ["--quiet", "origin", commit]);
		if (
			git(dir, "show", "-s", "--format=%P", commit) !== base ||
			git(dir, "rev-parse", `${commit}^{tree}`) !== tree
		)
			throw new Error("Existing promotion differs from the reviewed content");
	} else {
		git(dir, "commit", "-s", "-m", title);
		commit = git(dir, "rev-parse", "HEAD");
		if (target.mode === "queue" && git(dir, "show", "-s", "--format=%P", commit) !== base)
			throw new Error(`The new commit ${commit} is not based directly on ${base}`);
	}
	if (git(dir, "rev-parse", `${commit}^{tree}`) !== tree)
		throw new Error("Commit differs from the verified files");
	scan(dir, [ref, title, body, git(dir, "cat-file", "commit", commit)].join("\n"));
	scan(dir, git(dir, "diff", "--binary", "--no-renames", base, commit), "surface");
	if (git(dir, "remote", "get-url", "--push", "--all", "origin") !== remote(repo))
		throw new Error("Unexpected push destination");
	if (!prior) {
		unchanged(repo, base);
		if (!existing) git(dir, "push", "origin", `${commit}:${ref}`);
		url = gh(
			"pr",
			"create",
			"-R",
			repo,
			"--head",
			branch,
			"--base",
			"main",
			"--title",
			title,
			"--body",
			body,
		);
	} else url = prior.url;
	console.log(url);
	const proposal: Proposal = {
		dir,
		target,
		base,
		branch,
		title,
		body,
		commit,
		tree,
		url,
		number: Number(url.split("/").at(-1)),
		pair: `record:${base}:${commit}`,
		said: new Set(),
	};
	if (target.mode === "direct") return mergeDirectly(proposal);
	// The release owner can authorize the record while its checks still run.
	if (target.hold && prior?.state !== "MERGED")
		console.log(`Head ${commit}\n${holdCommand(repo, proposal.pair)}`);
	return mergeThroughQueue(proposal);
}
export function assertReviewed(sha: string) {
	const pulls = apiGet<
		{ merged_at: string | null; merge_commit_sha: string; base: { ref: string } }[]
	>(`repos/${core}/commits/${requireSha(sha)}/pulls`);
	if (!pulls.some((p) => p.merged_at && p.merge_commit_sha === sha && p.base.ref === "main"))
		throw new Error("Select the reviewed merge commit from main");
}
