import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { readChangesets } from "@changesets/read";
import { parse } from "semver";
import type { PlannedRelease, ReleasePlan } from "../../.github/scripts/npm-publish";
import { apiGet, command, git, gitRead, isGhNotFound, scan } from "./io";
import { core, read, requireSha } from "./policy";

const repository = `https://github.com/${core}`;
// GitHub rejects bodies over 125,000 characters. Leave room for later edits by hand.
export const maxBody = 100_000;
export const checkpointFile = "github-release.json";

export type WaveRelease = {
	tag: string;
	title: string;
	body: string;
	sha: string;
	releaseRecord: string;
	runUrl: string;
};
type Wave = Pick<WaveRelease, "sha" | "releaseRecord" | "runUrl"> & {
	plan: ReleasePlan;
	// The UTC day the publish workflow was created, as in the npm tag.
	date: string;
};

export const waveTag = (date: string, sha: string) => `npm-${date}-${requireSha(sha).slice(0, 12)}`;
export const runLink = (id: string) => `${repository}/actions/runs/${id}`;

// Every wave release may become Latest, so it can only describe stable versions. Stable 0.x counts.
export function assertStableVersions(releases: readonly PlannedRelease[]) {
	for (const { name, newVersion } of releases) {
		const parsed = parse(newVersion);
		// parse() also accepts a leading v, surrounding spaces and build metadata.
		if (!parsed || (!parsed.prerelease.length && parsed.version !== newVersion))
			throw new Error(`Invalid release version ${name}@${newVersion}`);
		if (parsed.prerelease.length)
			throw new Error(`Prerelease ${name}@${newVersion} cannot join an npm wave release`);
	}
}

// A 0.x minor may be breaking, since the planner refuses 0.x majors.
const mayBreak = (type: string, oldVersion: string) =>
	type === "major" || (type === "minor" && oldVersion.startsWith("0."));

async function loadChangesets(dir: string, sha: string, ids: readonly string[]) {
	const loaded = new Map<string, { bumps: Map<string, string>; summary: string }>();
	if (!ids.length) return loaded;
	const stage = mkdtempSync(join(tmpdir(), "rolebook-changeset-"));
	try {
		for (const [index, id] of ids.entries()) {
			if (
				!id ||
				id === "." ||
				id === ".." ||
				id.includes("/") ||
				id.includes("\\") ||
				id.includes("\0")
			)
				throw new Error(`Invalid changeset ID ${id}`);
			const source = git(dir, "show", `${sha}:.changeset/${id}.md`).replaceAll("\r\n", "\n");
			const slot = join(stage, String(index));
			mkdirSync(join(slot, ".changeset"), { recursive: true });
			writeFileSync(join(slot, ".changeset", "entry.md"), source);
			let entries: Awaited<ReturnType<typeof readChangesets>>;
			try {
				entries = await readChangesets(slot);
			} catch (cause) {
				throw new Error(`Unexpected changeset format in ${id} at ${sha}`, { cause });
			}
			const [entry] = entries;
			if (entries.length !== 1 || !entry)
				throw new Error(`Unexpected changeset format in ${id} at ${sha}`);
			loaded.set(id, {
				bumps: new Map(entry.releases.map((r) => [r.name, r.type])),
				summary: entry.summary,
			});
		}
		return loaded;
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

async function groupedNotes(dir: string, sha: string, releases: readonly PlannedRelease[]) {
	const groups = new Map<string, PlannedRelease[]>();
	const dependencyOnly: PlannedRelease[] = [];
	for (const release of releases) {
		if (!release.changesetIds) throw new Error(`Missing changeset IDs for ${release.name}`);
		if (!release.changesetIds.length) dependencyOnly.push(release);
		for (const id of release.changesetIds) {
			const members = groups.get(id) ?? [];
			if (!members.includes(release)) members.push(release);
			groups.set(id, members);
		}
	}
	const parsed = await loadChangesets(dir, sha, [...groups.keys()]);
	const sections = [...groups].map(([id, members]) => {
		const entry = parsed.get(id);
		if (!entry) throw new Error(`Missing parsed changeset ${id} at ${sha}`);
		const allInitial = members.every((m) => Boolean(m.initial));
		if (members.some((m) => m.initial) && !allInitial)
			throw new Error(`Changeset ${id} at ${sha} cannot mix initial and bump releases`);
		const bump = (member: PlannedRelease) => {
			const type = entry.bumps.get(member.name);
			if (!type) throw new Error(`Changeset ${id} at ${sha} does not list ${member.name}`);
			if (member.initial) {
				if (type !== "none")
					throw new Error(`Initial changeset ${id} at ${sha} lists ${member.name} as ${type}`);
				return "initial";
			}
			if (type === "none")
				throw new Error(`Changeset ${id} at ${sha} lists ${member.name} as none`);
			return type;
		};
		const resolved = members.map((member) => ({ member, type: bump(member) }));
		const heading = resolved
			.map(({ member, type }) => `\`${member.name}\` ${member.newVersion} (${type})`)
			.join(", ");
		let notes = entry.summary.replaceAll("\r\n", "\n").trim();
		if (allInitial) notes = notes.replace(/^initial:\s*/, "");
		notes = notes.replace(/^[ \t]*(?:Docs|Skills) unchanged:.*(?:\n|$)/gim, "").trim();
		return {
			breaking: resolved.some(({ member, type }) => mayBreak(type, member.oldVersion)),
			text: `### ${heading}\n\n${notes || "No further notes."}`,
		};
	});
	const text = [...sections.filter((s) => s.breaking), ...sections.filter((s) => !s.breaking)].map(
		(s) => s.text,
	);
	if (dependencyOnly.length)
		text.push(
			[
				"### Dependency-only updates",
				"",
				...dependencyOnly.map((r) => `- \`${r.name}\` ${r.oldVersion} to ${r.newVersion}`),
			].join("\n"),
		);
	return ["## Changes", ...text].join("\n\n");
}

// Reads only Git objects, so any clone that holds `sha` and `releaseRecord` can render a past wave.
export async function waveRelease(dir: string, wave: Wave): Promise<WaveRelease> {
	const { plan, date, sha, releaseRecord, runUrl } = wave;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Expected a release date");
	requireSha(releaseRecord);
	if (!plan.releases.length) throw new Error("No package release planned");
	assertStableVersions(plan.releases);
	const releases = [
		...plan.releases.filter((r) => mayBreak(r.type, r.oldVersion)),
		...plan.releases.filter((r) => !mayBreak(r.type, r.oldVersion)),
	];
	const rows = releases.map((r) => {
		const path = posix.join(r.directory, "CHANGELOG.md");
		// ls-tree is empty for a missing file and fails for a missing commit.
		const changelog = git(dir, "ls-tree", "--name-only", releaseRecord, "--", path)
			? `[Changelog](${repository}/blob/${releaseRecord}/${path})`
			: "—";
		const [from, change] = r.initial ? ["unpublished", "initial"] : [r.oldVersion, r.type];
		return `| \`${r.name}\` | ${from} | ${r.newVersion} | ${change} | ${changelog} |`;
	});
	const render = (notes: string) =>
		[
			[
				"| Package | From | To | Change | Changelog |",
				"| --- | --- | --- | --- | --- |",
				...rows,
			].join("\n"),
			notes,
			[
				"## Provenance",
				"",
				`- Source commit: [${sha}](${repository}/commit/${sha})`,
				`- Release record: [${releaseRecord}](${repository}/commit/${releaseRecord})`,
				`- Publish workflow: [GitHub Actions run](${runUrl})`,
			].join("\n"),
		].join("\n\n");
	let body = render(await groupedNotes(dir, sha, releases));
	if (body.length > maxBody)
		body = render("The notes for this release are too long to list here. See each changelog.");
	if (body.length > maxBody) throw new Error("The release table exceeds the size limit");
	return {
		tag: waveTag(date, sha),
		// Dependabot matches a version at the end of a tag or title. Never end in a bare version.
		title: `Rolebook npm packages ${date}`,
		body,
		sha,
		releaseRecord,
		runUrl,
	};
}

export function scanRelease(dir: string, { title, body }: Pick<WaveRelease, "title" | "body">) {
	for (const mode of ["pr", "surface"]) scan(dir, `${title}\n${body}`, mode);
}

type Published = {
	tag_name: string;
	name: string | null;
	body: string | null;
	draft: boolean;
	prerelease: boolean;
	assets: unknown[];
};

function remoteCommit(dir: string, tag: string, requireAnnotated = false) {
	const ref = `refs/tags/${tag}`;
	const refs = new Map(
		gitRead(dir, "ls-remote", ["origin", ref, `${ref}^{}`])
			.split("\n")
			.map((line) => {
				const [commit = "", name = ""] = line.split("\t");
				return [name, commit] as const;
			}),
	);
	// Only an annotated tag has a peeled entry. A lightweight tag names the commit itself.
	const peeled = refs.get(`${ref}^{}`);
	const direct = refs.get(ref);
	if (!peeled && !direct) throw new Error(`Missing remote tag ${tag}`);
	if (requireAnnotated && !peeled) throw new Error(`Remote tag ${tag} is not an annotated tag`);
	return requireSha(peeled ?? direct ?? "");
}
function verifyTag(dir: string, { tag, sha }: WaveRelease) {
	if (remoteCommit(dir, tag, true) !== sha) throw new Error(`Remote tag ${tag} is not at ${sha}`);
}

// Whether the wave is already published. The tag endpoint hides drafts, so list every release.
function published(dir: string, release: WaveRelease) {
	const matches = apiGet<Published[][]>(`repos/${core}/releases?per_page=100`, { paginate: true })
		.flat()
		.filter((r) => r.tag_name === release.tag);
	if (matches.some((r) => r.draft))
		throw new Error(
			`A draft release exists for ${release.tag}. Inspect and delete the draft, then resume.`,
		);
	const [match] = matches;
	if (!match) return false;
	if (match.draft !== false || match.prerelease !== false || match.assets.length !== 0)
		throw new Error(`Unexpected prerelease or assets on the published release ${release.tag}`);
	verifyTag(dir, release);
	const text = (value: string | null) => (value ?? "").replaceAll("\r\n", "\n").trim();
	// GitHub allows editing both on an immutable release.
	if (text(match.name) !== text(release.title) || text(match.body) !== text(release.body))
		console.warn(`The title or notes of ${release.tag} differ from the generated release.`);
	return true;
}

function isAncestor(dir: string, ancestor: string, descendant: string) {
	try {
		git(dir, "merge-base", "--is-ancestor", ancestor, descendant);
		return true;
	} catch (error) {
		// Any other status means Git could not compare the commits.
		if ((error as { status?: unknown } | null)?.status === 1) return false;
		throw error;
	}
}

// A late resume must not take Latest from a newer wave. Any other Latest gives way to this one.
function becomesLatest(dir: string, sha: string) {
	let latest: string;
	try {
		latest = apiGet<{ tag_name: string }>(`repos/${core}/releases/latest`).tag_name;
	} catch (error) {
		if (isGhNotFound(error)) return true;
		throw error;
	}
	if (!latest.startsWith("npm-")) return true;
	const latestSha = remoteCommit(dir, latest);
	gitRead(dir, "fetch", ["--quiet", "origin", `refs/tags/${latest}`]);
	if (isAncestor(dir, sha, latestSha)) return false;
	if (isAncestor(dir, latestSha, sha)) return true;
	throw new Error(`Cannot order ${sha} against the Latest release ${latest}`);
}

export function publishWave(dir: string, release: WaveRelease) {
	const url = `${repository}/releases/tag/${release.tag}`;
	if (published(dir, release)) {
		console.log("GitHub Release already published", url);
		return;
	}
	scanRelease(dir, release);
	const latest = becomesLatest(dir, release.sha) ? "--latest" : "--latest=false";
	verifyTag(dir, release);
	try {
		command(
			dir,
			[
				"gh",
				"release",
				"create",
				release.tag,
				"-R",
				core,
				"--verify-tag",
				"--title",
				release.title,
				"--notes-file",
				"-",
				latest,
			],
			release.body,
		);
	} catch (cause) {
		// The request may have succeeded. Read once and never submit a second create.
		if (!published(dir, release))
			throw new Error(
				`GitHub Release ${release.tag} was not created. Fix the cause and run resume ${release.sha}.`,
				{ cause },
			);
	}
	console.log("GitHub Release published", url);
}

// Finishes a saved wave release. The checkpoint stays until GitHub confirms the release.
export function completeWave(dir: string, file: string, sha: string) {
	const release = read<WaveRelease>(file);
	if (
		release.sha !== sha ||
		!/^npm-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(release.tag) ||
		!release.tag.endsWith(`-${sha.slice(0, 12)}`) ||
		!release.title ||
		!release.body
	)
		throw new Error(`Invalid saved release in ${file}`);
	publishWave(dir, release);
	rmSync(file);
}
