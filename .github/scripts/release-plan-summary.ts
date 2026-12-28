import type { DiscoveredPackage, PlannedRelease, ReleaseDocument } from "./release-plan";

/** GitHub refuses a step summary over 1 MiB. A plan far below that is already too long to read. */
export const SUMMARY_MAX_BYTES = 64 * 1024;
const MAX_CHANGES = 20;
const MAX_DEFERRED = 20;

/**
 * Pull request text as an inline code span, where Markdown, HTML, links and mentions stay plain
 * text. Control, bidirectional and other invisible characters could still change what is shown.
 */
function code(text: string, max = 100): string {
	const line = text
		.replace(/[\p{C}\p{Z}]+/gu, " ")
		.replaceAll("`", "'")
		.trim();
	const characters = [...line];
	const shown = characters.length > max ? `${characters.slice(0, max - 1).join("")}…` : line;
	return `\`${shown || "?"}\``;
}

function row(cells: readonly string[]): string {
	// Escape backslashes first so each literal pipe follows an odd number of backslashes.
	return `| ${cells.map((cell) => cell.replaceAll("\\", "\\\\").replaceAll("|", "\\|")).join(" | ")} |`;
}

/** The published dependency ranges that this release changes, from the planner's own versions. */
function rangeChanges(
	release: PlannedRelease,
	manifest: DiscoveredPackage["manifest"] | undefined,
	releases: ReadonlyMap<string, PlannedRelease>,
): string[] {
	const changes: string[] = [];
	for (const [field, label] of [
		["dependencies", "dependency"],
		["optionalDependencies", "optional dependency"],
		["peerDependencies", "peer"],
	] as const)
		for (const [name, range] of Object.entries(manifest?.[field] ?? {})) {
			let from = range;
			let to =
				field === "peerDependencies" && Object.hasOwn(release.peerUpdates, name)
					? release.peerUpdates[name]
					: undefined;
			const target = releases.get(name);
			// Packing replaces these ranges with the version of the workspace package.
			const operator = /^workspace:([*^~])$/.exec(range)?.[1];
			if (operator !== undefined && target) {
				const prefix = operator === "*" ? "" : operator;
				from = prefix + target.oldVersion;
				to = prefix + target.newVersion;
			}
			if (to !== undefined && to !== from)
				changes.push(
					`${label} ${code(name)} ${release.initial ? "" : `${code(from)} → `}${code(to)}`,
				);
		}
	return changes;
}

/** The pending release plan as Markdown for reviewers. It informs only and decides nothing. */
export function releasePlanSummary(
	document: Pick<ReleaseDocument, "releases" | "refused">,
	packages: ReadonlyArray<Pick<DiscoveredPackage, "name" | "manifest">>,
): string {
	const { releases, refused } = document;
	const lines = [
		"## Pending package releases",
		"",
		"For review only. This plan combines every pending changeset on this commit, including those already on the base branch.",
		"",
	];
	if (refused !== undefined) {
		const notes = refused.split("\n").filter((note) => note.trim());
		lines.push(
			"**Deferred:** release preparation is blocked while these notes remain.",
			"",
			...notes.slice(0, MAX_DEFERRED).map((note) => `- ${code(note, 300)}`),
			...(notes.length > MAX_DEFERRED ? [`- ${notes.length - MAX_DEFERRED} more lines`] : []),
			"",
		);
	}
	if (releases.length === 0) return `${[...lines, "No package release is pending."].join("\n")}\n`;

	lines.push(
		"| Package | From | To | Bump | Reason | Published range changes |",
		"| --- | --- | --- | --- | --- | --- |",
	);
	const byName = new Map(releases.map((release) => [release.name, release]));
	const manifests = new Map(packages.map(({ name, manifest }) => [name, manifest]));
	let bytes = Buffer.byteLength(lines.join("\n"));
	for (const [index, release] of releases.entries()) {
		const changes = rangeChanges(release, manifests.get(release.name), byName);
		if (changes.length > MAX_CHANGES)
			changes.push(`${changes.splice(MAX_CHANGES).length} more changes`);
		const count = release.changesetIds.length;
		const line = row([
			code(release.name),
			release.initial ? "unpublished" : code(release.oldVersion),
			code(release.newVersion),
			release.initial ? "initial publication" : release.type,
			release.explicit
				? `explicit, ${count} ${count === 1 ? "changeset" : "changesets"}`
				: "derived from a dependency",
			changes.join("<br>") || "none",
		]);
		bytes += Buffer.byteLength(line) + 1;
		// The rest of the budget is for the closing line.
		if (bytes > SUMMARY_MAX_BYTES - 200) {
			lines.push("", `${releases.length - index} more packages do not fit in this summary.`);
			break;
		}
		lines.push(line);
	}
	return `${lines.join("\n")}\n`;
}
