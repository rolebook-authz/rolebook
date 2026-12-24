import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ReleasePlan, VerifiedArtifact } from "../../.github/scripts/npm-publish";

export const core = "rolebook-authz/rolebook";
export const skills = `${core}-skills`;
export const website = `${core}-website`;
export const inventoryPath = ".github/ci/release-inventory.json";
export const installPath = "docs/site/installation.mdx";
export const mcpManifestPath = "packages/cli/server.json";

export const isSha = (value: unknown): value is string =>
	typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

export function requireSha(value: string) {
	if (!isSha(value)) throw new Error("Expected a full lowercase commit SHA");
	return value;
}

export function coverage(files: string[], rationale: string) {
	const runtime = files.some(
		(path) => /^(packages\/[^/]+\/)?src\//.test(path) && !/\.(test|spec)\./.test(path),
	);
	if (!runtime) return;
	for (const [label, pattern] of [
		["Docs", /^docs\/site\/.*\.mdx$/],
		["Skills", /^skills\/(src\/|manifest\.json$|public\/)/],
	] as const) {
		if (
			!files.some((path) => pattern.test(path)) &&
			!new RegExp(`^${label} unchanged: \\S.{9,}$`, "mi").test(rationale)
		)
			throw new Error(
				`Update ${label} or explain in the changeset with “${label} unchanged: <reason>”.`,
			);
	}
}

export type Run = {
	id: number;
	path: string;
	event: string;
	head_sha: string;
	head_branch: string;
	conclusion: string | null;
	repository: { full_name: string };
	display_title: string;
	created_at: string;
};
const runTitle = (sha: string) => `Publish npm ${sha} (dry run false)`;
/**
 * GitHub can return a dispatched run before it applies the workflow's `run-name`. True for the
 * expected run, still pending, whose title is not a rendered `run-name`. A rendered title that
 * differs, a dry run included, is another run and is left to `checkRun`. Any other mismatch throws.
 */
export function awaitingTitle(run: Run, sha: string, expectedId: string) {
	if (
		run.conclusion !== null ||
		/^Publish npm \S+ \(dry run (true|false)\)$/.test(run.display_title)
	)
		return false;
	checkRun({ ...run, display_title: runTitle(sha) }, sha, expectedId, true);
	return true;
}
export function checkRun(run: Run, sha: string, expectedId: string, allowPending = false) {
	if (
		!/^[1-9]\d*$/.test(expectedId) ||
		typeof run.id !== "number" ||
		!Number.isSafeInteger(run.id) ||
		String(run.id) !== expectedId ||
		run.repository.full_name !== core ||
		run.path !== ".github/workflows/npm-publish.yml" ||
		run.event !== "workflow_dispatch" ||
		run.head_branch !== "main" ||
		run.head_sha !== requireSha(sha) ||
		run.display_title !== runTitle(sha) ||
		(run.conclusion !== "success" && !(allowPending && run.conclusion === null))
	) {
		throw new Error("Expected a successful live npm workflow on the selected main commit");
	}
}

export function checkRegistry(
	artifact: VerifiedArtifact,
	record: {
		name: string;
		version: string;
		dist?: { integrity?: string; attestations?: { url?: string } };
	},
) {
	if (
		record.name !== artifact.name ||
		record.version !== artifact.version ||
		record.dist?.integrity !== artifact.integrity ||
		!record.dist.attestations?.url
	)
		throw new Error(`Registry, integrity or provenance mismatch for ${artifact.name}`);
}

export function read<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8"));
}
export function write(path: string, value: unknown) {
	writeFileSync(path, `${JSON.stringify(value, null, "\t")}\n`);
}
// Replace state files in one step so an interruption leaves either the old or the new file.
export function persist(file: string, value: unknown) {
	write(`${file}.tmp`, value);
	renameSync(`${file}.tmp`, file);
}
type Inventory = {
	checkedOn: string;
	packages: {
		name: string;
		directory: string;
		latestPublished: string | null;
		intendedVersion: string;
	}[];
};

/** The MCP Registry listing names the published CLI version twice. */
function recordMcpVersion(dir: string, version: string) {
	const path = join(dir, mcpManifestPath);
	const listing = read<{
		version: string;
		packages: { identifier: string; version: string }[];
	}>(path);
	const entries = listing.packages.filter((entry) => entry.identifier === "@rolebook/cli");
	if (entries.length !== 1)
		throw new Error("Expected one @rolebook/cli package in the MCP listing");
	listing.version = version;
	for (const entry of entries) entry.version = version;
	write(path, listing);
}

export function recordRelease(dir: string, plan: ReleasePlan, date: string) {
	const inventory = read<Inventory>(join(dir, inventoryPath));
	let guide = readFileSync(join(dir, installPath), "utf8");
	for (const release of plan.releases) {
		const row = inventory.packages.find((pkg) => pkg.name === release.name);
		if (
			!row ||
			row.directory !== release.directory ||
			!/^(\.|packages\/[a-z0-9-]+)$/.test(row.directory)
		)
			throw new Error(`Missing or unexpected inventory mapping for ${release.name}`);
		const pkg = read<{ name: string; version: string }>(join(dir, row.directory, "package.json"));
		if (
			pkg.name !== row.name ||
			pkg.version !== release.newVersion ||
			(row.latestPublished !== null && row.latestPublished !== release.oldVersion)
		)
			throw new Error(`Stale package or inventory for ${row.name}`);
		const prefix = `| \`${row.name}\` | `;
		const previous = `${prefix + (row.latestPublished ?? "unpublished")} |`;
		if (guide.split("\n").filter((line) => line.startsWith(previous)).length !== 1)
			throw new Error(
				`Expected one reviewed installation row for ${
					row.name
				} with the previous version or unpublished`,
			);
		guide = guide.replace(previous, `${prefix + pkg.version} |`);
		// The install commands pin majors, so a new major would otherwise leave them on the old one.
		const major = (version: string) => version.split(".")[0];
		guide = guide.replace(
			new RegExp(`(${row.name}@)${major(release.oldVersion)}(?![\\w.-])`, "g"),
			`$1${major(pkg.version)}`,
		);
		if (row.name === "@rolebook/cli") recordMcpVersion(dir, pkg.version);
		row.latestPublished = pkg.version;
		row.intendedVersion = pkg.version;
	}
	inventory.checkedOn = date;
	write(join(dir, inventoryPath), inventory);
	writeFileSync(join(dir, installPath), guide);
}

export function validatePaths(files: string[], dirs: string[]) {
	const allowed = new Set([
		"bun.lock",
		...dirs.flatMap((dir) => ["package.json", "CHANGELOG.md"].map((file) => join(dir, file))),
	]);
	if (
		!files.length ||
		files.some(
			(file) => !allowed.has(file) && !/^\.changeset\/(?!README\.md$)[^/]+\.md$/i.test(file),
		)
	)
		throw new Error("Unexpected release patch paths");
}

export function approvalSummary(plan: ReleasePlan) {
	return [
		"## Release candidate",
		"",
		`Source: ${plan.sourceCommit}`,
		"",
		"| Package | From | To | Change |",
		"| --- | --- | --- | --- |",
		...plan.releases.map((r) => `| ${[r.name, r.oldVersion, r.newVersion, r.type].join(" | ")} |`),
		"",
		"Review breaking changes, migration guidance, package ranges and the attached release patch before approval.",
		"After registry verification, the maintainer command proposes the release record, compatible skills and pinned site in order.",
		"",
		`Patch SHA-256: ${plan.patchSha256}`,
		"",
		...(plan.artifacts ?? []).map((a) => `- ${a.name} SHA-256: ${a.sha256}`),
		"",
	].join("\n");
}
