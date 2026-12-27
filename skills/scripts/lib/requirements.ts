import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
	BuildFailure,
	type Manifest,
	type Mode,
	PACKAGE_DIRS,
	type Requirement,
	type Resolution,
	type Resolver,
} from "./manifest.js";

export interface NpmResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

/** 404 is unpublished. Any other npm failure is an error the build aborts on. */
export function classifyNpmView(
	exitCode: number,
	stdout: string,
	stderr: string,
): string[] | "unpublished" {
	const combined = `${stdout}\n${stderr}`;
	if (exitCode !== 0) {
		if (/E404|404 Not Found/.test(combined)) return "unpublished";
		throw new BuildFailure(
			stdout.trim() || stderr.trim() || "npm",
			`npm view failed with status ${exitCode}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch (error) {
		throw new BuildFailure(
			"npm",
			error instanceof Error ? error.message : "npm view did not return JSON",
		);
	}
	if (typeof parsed === "string") return [parsed];
	if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
	throw new BuildFailure("npm", "npm view versions JSON was not a string or an array of strings");
}

export async function fetchPublishedVersions(
	packageName: string,
	run: (packageName: string) => NpmResult | Promise<NpmResult> = defaultNpmView,
): Promise<string[] | "unpublished"> {
	const result = await run(packageName);
	return classifyNpmView(result.exitCode, result.stdout, result.stderr);
}

export type PublishedVersionLookup = (
	packageName: string,
) => Promise<readonly string[] | "unpublished">;

/**
 * Looks each package up once and then repeats that answer, so every step of one release check sees
 * the same registry state. Create one per invocation. A failed lookup throws and is not kept.
 */
export function publishedVersionSnapshot(
	lookup: PublishedVersionLookup = fetchPublishedVersions,
): PublishedVersionLookup {
	const known = new Map<string, readonly string[] | "unpublished">();
	return async (packageName) => {
		const cached = known.get(packageName);
		if (cached !== undefined) return cached;
		const versions = await lookup(packageName);
		known.set(packageName, versions);
		return versions;
	};
}

function defaultNpmView(packageName: string): NpmResult {
	const result = Bun.spawnSync({
		cmd: ["npm", "view", packageName, "versions", "--json"],
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: result.exitCode,
		stdout: result.stdout.toString(),
		stderr: result.stderr.toString(),
	};
}

function satisfying(versions: readonly string[], range: string): Resolution {
	const matches = versions.filter((version) => {
		try {
			return Bun.semver.satisfies(version, range);
		} catch {
			return false;
		}
	});
	if (matches.length === 0) return { resolved: false };
	matches.sort((left, right) => Bun.semver.order(left, right));
	const lowest = matches[0];
	const highest = matches[matches.length - 1];
	if (!lowest || !highest) return { resolved: false };
	return { resolved: true, lowest, highest };
}

type WorkspaceRelease = { name: string; oldVersion: string; newVersion: string };

// The release record updates package.json only after publication. Check the code
// in this checkout against the same candidate versions used for the tarballs.
async function workspaceReleases(skillsRoot: string): Promise<WorkspaceRelease[]> {
	const { loadReleasePlan } = await import("../../../.github/scripts/release-plan.js");
	const { document, staging } = await loadReleasePlan(resolve(skillsRoot, ".."));
	try {
		// A deferred publication still has proposed versions for local verification.
		return document.releases;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

export function resolveWorkspace(
	requirement: Requirement,
	skillsRoot: string,
	releases: readonly WorkspaceRelease[] = [],
): Resolution {
	const relative = PACKAGE_DIRS[requirement.package];
	if (!relative) {
		throw new BuildFailure(requirement.package, "no workspace package directory");
	}
	const file = resolve(skillsRoot, relative, "package.json");
	const parsed = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown };
	if (typeof parsed.version !== "string") {
		throw new BuildFailure(file, "workspace package has no version");
	}
	const planned = releases.find((item) => item.name === requirement.package);
	if (planned && planned.oldVersion !== parsed.version) {
		throw new BuildFailure(file, "release plan does not match the workspace version");
	}
	const version = planned?.newVersion ?? parsed.version;
	if (!Bun.semver.satisfies(version, requirement.range)) {
		throw new BuildFailure(
			file,
			`workspace version ${version} does not satisfy ${requirement.range}`,
		);
	}
	// Workspace verification includes the SQLite examples and all companions.
	if (requirement.sqliteRange && !Bun.semver.satisfies(version, requirement.sqliteRange)) {
		throw new BuildFailure(
			file,
			`workspace version ${version} does not satisfy the SQLite requirement ${requirement.sqliteRange}`,
		);
	}
	return { resolved: true, lowest: version, highest: version };
}

export async function resolveRelease(
	requirement: Requirement,
	lookup: PublishedVersionLookup = fetchPublishedVersions,
): Promise<Resolution> {
	const versions = await lookup(requirement.package);
	if (versions === "unpublished") return { resolved: false };
	return satisfying(versions, requirement.range);
}

export async function resolveAll(
	manifest: Manifest,
	mode: Mode,
	skillsRoot: string,
	resolver?: Resolver,
): Promise<Map<string, Resolution>> {
	const resolutions = new Map<string, Resolution>();
	const releases = mode === "workspace" && !resolver ? await workspaceReleases(skillsRoot) : [];
	for (const requirement of manifest.requirements) {
		const resolution = resolver
			? await resolver(requirement)
			: mode === "workspace"
				? resolveWorkspace(requirement, skillsRoot, releases)
				: await resolveRelease(requirement);
		resolutions.set(requirement.id, resolution);
	}
	return resolutions;
}

export function skipReason(
	requires: readonly string[],
	requiresAny: readonly (readonly string[])[],
	resolutions: ReadonlyMap<string, Resolution>,
): string | undefined {
	for (const id of requires) {
		if (!resolutions.get(id)?.resolved) return `requires ${id} is unresolved`;
	}
	for (const group of requiresAny) {
		if (!group.some((id) => resolutions.get(id)?.resolved)) {
			return `requiresAny group ${group.join(" ")} has no resolved member`;
		}
	}
	return undefined;
}
