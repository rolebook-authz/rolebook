import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	sha256Hex,
	verifyReleaseArtifacts,
	type ReleasePlan,
	type VerifiedArtifact,
} from "../../.github/scripts/npm-publish";
import {
	apiGet,
	apiGetBinary,
	command,
	fetchText,
	isGhNotFound,
	isTransientCommandError,
	scan,
	system,
} from "./io";
import { awaitingTitle, checkRegistry, checkRun, core, read, requireSha, type Run } from "./policy";

export function versions(plan: ReleasePlan) {
	return plan.releases
		.map((r) => `${r.name}@${r.newVersion}`)
		.sort()
		.join("\n");
}
export function digest(plan: ReleasePlan) {
	return sha256Hex(Buffer.from(versions(plan)));
}
export async function fetchJson(url: string) {
	return JSON.parse(await fetchText(url, { errorStyle: "http" }));
}
type Statement = {
	subject: { digest: { sha512: string } }[];
	predicate: {
		buildDefinition: { resolvedDependencies: { uri: string; digest: { gitCommit: string } }[] };
		runDetails: { metadata: { invocationId: string } };
	};
};
export function provenance(
	statement: Statement,
	artifact: VerifiedArtifact,
	sha: string,
	run: string,
) {
	const git = `https://github.com/${core}`;
	const invocation = statement.predicate.runDetails.metadata.invocationId;
	return (
		invocation.startsWith(`${git}/actions/runs/${run}/attempts/`) &&
		statement.subject.some(
			(subject) =>
				`sha512-${Buffer.from(subject.digest.sha512, "hex").toString("base64")}` ===
				artifact.integrity,
		) &&
		statement.predicate.buildDefinition.resolvedDependencies.some(
			(d) => d.uri === `git+${git}@refs/heads/main` && d.digest.gitCommit === sha,
		)
	);
}
export function inspectTarballs(dir: string, sha: string) {
	const files = verifyReleaseArtifacts(dir, sha);
	for (const { tarballPath } of files) {
		const listing = command(dir, ["tar", "-tzf", tarballPath]);
		const text = command(dir, ["tar", "-xzOf", tarballPath]);
		scan(dir, [listing, text].join("\n"), "surface");
	}
	return files;
}
export async function verifyRegistry(dir: string, sha: string, id: string) {
	const files = verifyReleaseArtifacts(dir, sha);
	for (const file of files) {
		const latest = await fetchJson(
			`https://registry.npmjs.org/${encodeURIComponent(file.name)}/latest`,
		);
		checkRegistry(file, latest);
		const endpoint = new URL(latest.dist.attestations.url);
		if (endpoint.origin !== "https://registry.npmjs.org") throw new Error("Unexpected registry");
		const proof = await fetchJson(endpoint.href);
		const entries: { predicateType: string; bundle: { dsseEnvelope: { payload: string } } }[] =
			proof.attestations;
		if (
			!entries.some(
				(entry) =>
					entry.predicateType === "https://slsa.dev/provenance/v1" &&
					provenance(
						JSON.parse(Buffer.from(entry.bundle.dsseEnvelope.payload, "base64").toString()),
						file,
						sha,
						id,
					),
			)
		)
			throw new Error(`Unexpected provenance for ${file.name}`);
	}
}

export function cacheArtifact(state: string, runPath: string, deadline?: number) {
	const zip = join(state, "release.zip");
	const receipt = join(state, "digest");
	if (!existsSync(zip)) {
		const { artifacts } = apiGet<{
			artifacts: { id: number; name: string; digest: string; expired: boolean }[];
		}>(`${runPath}/artifacts`, { deadline });
		const found = artifacts.filter((a) => a.name === "npm-release-prep");
		if (!found.length) return false;
		const item = found[0];
		if (!item || found.length !== 1 || item.expired || !item.digest.startsWith("sha256:"))
			throw new Error("Missing or ambiguous release artifact. Reconcile manually.");
		const bytes = apiGetBinary(`repos/${core}/actions/artifacts/${item.id}/zip`, { deadline });
		const part = `${zip}.part`;
		writeFileSync(part, bytes);
		if (`sha256:${sha256Hex(readFileSync(part))}` !== item.digest)
			throw new Error("Artifact download digest mismatch");
		writeFileSync(receipt, item.digest);
		renameSync(part, zip);
	}
	if (`sha256:${sha256Hex(readFileSync(zip))}` !== readFileSync(receipt, "utf8"))
		throw new Error("Cached release digest mismatch");
	return true;
}

export function recoverRun(runs: (Run & { id: number })[], sha: string) {
	const matches = runs.filter(
		(run) =>
			run.repository.full_name === core &&
			run.head_sha === requireSha(sha) &&
			run.head_branch === "main" &&
			run.event === "workflow_dispatch" &&
			run.path === ".github/workflows/npm-publish.yml" &&
			run.display_title === `Publish npm ${sha} (dry run false)`,
	);
	if (matches.length > 1)
		throw new Error(
			"Ambiguous dispatch. Inspect the matching runs and specify the original run ID.",
		);
	const match = matches[0];
	if (!match)
		throw new Error(
			"No matching dispatch found. If it was just dispatched, wait briefly and retry resume; otherwise verify Actions and npm before archiving the candidate as described in docs/RELEASING.md.",
		);
	return String(match.id);
}
export function lookupRun(sha: string) {
	const pages = apiGet<{ workflow_runs: (Run & { id: number })[] }[]>(
		`repos/${core}/actions/workflows/npm-publish.yml/runs?head_sha=${requireSha(sha)}&event=workflow_dispatch&per_page=100`,
		{ paginate: true },
	);
	return recoverRun(
		pages.flatMap((page) => page.workflow_runs),
		sha,
	);
}
const TITLE_WAIT_MS = 60_000;
function titleTimeout(id: string, sha: string, options?: ErrorOptions) {
	return new Error(
		`Workflow run ${id} did not show its title within 60s. Wait briefly and run resume ${sha} ${id}.`,
		options,
	);
}
async function pauseForTitle(deadline: number) {
	await system.delay(Math.max(0, Math.min(3000, deadline - system.now())));
}
/** Checks a run named by its ID, and waits up to 60 seconds for its title to be rendered. */
export async function identifyRun(id: string, sha: string) {
	const titleDeadline = system.now() + TITLE_WAIT_MS;
	for (;;) {
		if (system.now() >= titleDeadline) throw titleTimeout(id, sha);
		let run: Run;
		try {
			run = apiGet<Run>(`repos/${core}/actions/runs/${id}`, { deadline: titleDeadline });
		} catch (error) {
			if (system.now() >= titleDeadline && isTransientCommandError("gh", error))
				throw titleTimeout(id, sha, { cause: error });
			throw error;
		}
		if (system.now() >= titleDeadline) throw titleTimeout(id, sha);
		if (!awaitingTitle(run, sha, id)) return checkRun(run, sha, id, true);
		await pauseForTitle(titleDeadline);
	}
}
export function archiveMembers(entries: string[]) {
	if (
		new Set(entries).size !== entries.length ||
		!entries.includes("release-plan.json") ||
		!entries.includes("release.patch") ||
		entries.some(
			(path) => !/^(release-plan\.json|release\.patch|tarballs\/(?:[\w.-]+\.tgz)?)$/.test(path),
		)
	)
		throw new Error("Missing, duplicate or unexpected archive member");
}
export async function approvedRun(
	state: string,
	tmp: string,
	id: string,
	sha: string,
	expected: string,
	options?: { allowInitialNotFound?: boolean },
) {
	if (!/^[1-9]\d+$/.test(id)) throw new Error("Expected a workflow run ID");
	const runPath = `repos/${core}/actions/runs/${id}`;
	const dir = join(tmp, "artifacts");
	const deadline = system.now() + 90 * 60 * 1000;
	const notFoundDelays = [2000, 3000, 5000];
	const notFoundDeadline = options?.allowInitialNotFound ? system.now() + 60_000 : 0;
	// Three phases: the run is not visible yet, its title is pending, its title is verified.
	let titleDeadline = Number.POSITIVE_INFINITY;
	let seenRun = false;
	let titleVerified = false;
	let notFoundAttempt = 0;
	let lastNotFoundError: unknown;
	console.log("Checking the GitHub release archive. Wait for verification before approving.");
	while (system.now() < deadline) {
		const discovering = options?.allowInitialNotFound && !seenRun;
		const titlePending = seenRun && !titleVerified;
		if (titlePending && system.now() >= titleDeadline) throw titleTimeout(id, sha);
		let runDeadline = deadline;
		if (discovering) runDeadline = Math.min(notFoundDeadline, deadline);
		else if (titlePending) runDeadline = Math.min(titleDeadline, deadline);
		if (discovering && runDeadline <= system.now())
			throw new Error(
				`Dispatched workflow run ${id} was not visible within 60s. Wait briefly and run resume ${sha}.`,
				{ cause: lastNotFoundError },
			);
		let run: Run;
		try {
			run = apiGet<Run>(runPath, { deadline: runDeadline });
		} catch (error) {
			if (
				discovering &&
				(isGhNotFound(error) ||
					(notFoundAttempt > 0 &&
						system.now() >= notFoundDeadline &&
						isTransientCommandError("gh", error)))
			) {
				lastNotFoundError = error;
				const remaining = runDeadline - system.now();
				if (remaining > 0) {
					const wait =
						notFoundDelays[Math.min(notFoundAttempt++, notFoundDelays.length - 1)] ?? 5000;
					await system.delay(Math.min(wait, remaining));
				}
				continue;
			}
			if (
				titlePending &&
				system.now() >= titleDeadline &&
				titleDeadline <= deadline &&
				isTransientCommandError("gh", error)
			)
				throw titleTimeout(id, sha, { cause: error });
			throw error;
		}
		if (titlePending && system.now() >= titleDeadline) throw titleTimeout(id, sha);
		// The run can take most of a minute to become visible, which must not shorten this wait.
		if (!seenRun) titleDeadline = system.now() + TITLE_WAIT_MS;
		seenRun = true;
		// A verified title never becomes pending again: checkRun refuses a later placeholder.
		if (!titleVerified && awaitingTitle(run, sha, id)) {
			await pauseForTitle(titleDeadline);
			continue;
		}
		checkRun(run, sha, id, true);
		titleVerified = true;
		if (!existsSync(dir) && cacheArtifact(state, runPath, deadline)) {
			mkdirSync(dir);
			const zip = join(state, "release.zip");
			const entries = command(dir, ["unzip", "-Z1", zip]).split("\n");
			archiveMembers(entries);
			command(dir, ["unzip", "-q", zip]);
			inspectTarballs(dir, sha);
			const plan = read<ReleasePlan>(join(dir, "release-plan.json"));
			if (digest(plan) !== expected) throw new Error("Release package list changed");
			scan(dir, readFileSync(join(dir, "release.patch"), "utf8"), "surface");
			console.log("Verified and cached release artifact at", zip);
			if (!run.conclusion)
				console.log(
					`Review the verified release and approve in GitHub when ready: https://github.com/${core}/actions/runs/${id}`,
				);
		}
		if (run.conclusion) {
			checkRun(run, sha, id);
			if (!existsSync(dir))
				throw new Error("Missing release archive. Check the original run and artifact retention.");
			const approvals = apiGet<{ state: string; environments: { name: string }[] }[]>(
				`${runPath}/approvals`,
				{ deadline },
			);
			if (
				!approvals.some(
					(a) => a.state === "approved" && a.environments.some((e) => e.name === "Release"),
				)
			)
				throw new Error("Missing Release approval");
			await verifyRegistry(dir, sha, id);
			return { dir, date: run.created_at.slice(0, 10) };
		}
		await system.delay(15000);
	}
	throw new Error("Approval or publication still pending. Resume this run later.");
}
