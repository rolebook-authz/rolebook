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
	isTransientCommandError,
	remote,
	scan,
	system,
} from "./io";
import { core, inventoryPath, requireSha, website } from "./policy";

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

// Only generated files from a clean, disposable clone may enter a promotion.
export async function propose(
	dir: string,
	repo: string,
	base: string,
	branch: string,
	title: string,
	body: string,
) {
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
	const deadline = system.now() + 60 * 60 * 1000;
	let mergeSubmitted = false;
	let mergeDeadline = 0;
	let mergeError: unknown;
	const mergeTimeoutError = (cause?: unknown) =>
		mergeError ??
		new Error(
			`Merge confirmation timed out at ${url}. Resume after verifying merge state.`,
			cause === undefined ? undefined : { cause },
		);
	while (system.now() < deadline) {
		if (mergeSubmitted && mergeDeadline <= system.now()) throw mergeTimeoutError();
		let prRaw: string;
		try {
			prRaw = ghPrRead("view", [url, "--json", fields], {
				deadline: mergeSubmitted ? mergeDeadline : deadline,
			});
		} catch (error) {
			if (mergeSubmitted && (isTransientCommandError("gh", error) || system.now() >= mergeDeadline))
				throw mergeTimeoutError(error);
			throw error;
		}
		const pr: Pull = JSON.parse(prRaw);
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
			if (pr.mergeCommit) {
				const merged = requireSha(pr.mergeCommit.oid);
				gitRead(dir, "fetch", ["--quiet", "origin", merged], { deadline });
				if (git(dir, "rev-parse", `${merged}^{tree}`) !== tree)
					throw new Error("Unexpected merged content");
				onMain(dir, repo, merged);
				return merged;
			}
			if (!mergeSubmitted) throw new Error(`Review required at ${url}`);
		}
		if (mergeSubmitted) {
			if (pr.state === "CLOSED") throw mergeError ?? new Error(`Review required at ${url}`);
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
		if (
			ready(pr) &&
			reviewed(discussion(repo, url, deadline), commit, pr.reviewDecision === "APPROVED")
		) {
			if (repo === core) {
				const checks: { name: string; bucket: string }[] = JSON.parse(
					ghPrRead("checks", [url, "--required", "--json", "name,bucket"], { deadline }),
				);
				if (
					!["Affected checks", "CI Gate"].every((name) =>
						checks.some((c) => c.name === name && c.bucket === "pass"),
					)
				)
					throw new Error("Required checks missing");
			}
			unchanged(repo, base, deadline);
			try {
				commandCaptured(
					process.cwd(),
					"gh",
					["pr", "merge", url, "--merge", "--match-head-commit", commit],
					{ timeoutMs: 60_000 },
				);
				mergeSubmitted = true;
				mergeDeadline = Math.min(deadline, system.now() + 3 * 60 * 1000);
			} catch (error) {
				if (!isAmbiguousMergeError(error)) throw error;
				mergeSubmitted = true;
				mergeError = error;
				mergeDeadline = Math.min(deadline, system.now() + 60_000);
			}
			continue;
		}
		await system.delay(20000);
	}
	if (mergeSubmitted) throw mergeTimeoutError();
	throw new Error(`Review or checks still pending. Resume after resolving ${url}`);
}
export function assertReviewed(sha: string) {
	const pulls = apiGet<
		{ merged_at: string | null; merge_commit_sha: string; base: { ref: string } }[]
	>(`repos/${core}/commits/${requireSha(sha)}/pulls`);
	if (!pulls.some((p) => p.merged_at && p.merge_commit_sha === sha && p.base.ref === "main"))
		throw new Error("Select the reviewed merge commit from main");
}
