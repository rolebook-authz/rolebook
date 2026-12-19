import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { BuildResult } from "../scripts/build.js";
import { build } from "../scripts/build.js";
import { extractSnippets } from "../scripts/extract-snippets.js";
import { readPublicNames } from "../scripts/lib/exports.js";
import {
	loadManifest,
	PACKAGE_DIRS,
	REPO_ROOT,
	type Requirement,
	type Resolution,
	SKILLS_ROOT,
	type SkillSpec,
} from "../scripts/lib/manifest.js";
import { forbiddenHits, joinSegments, resolvedSet } from "../scripts/lib/markdown.js";
import {
	collectMethodAssertions,
	workspaceApiCheckCompilerOptions,
} from "../scripts/lib/mentions.js";

// Each scenario builds a release and runs tsc once per shipped skill. A CI runner
// needs more than Bun's 5 s default.
setDefaultTimeout(60_000);

const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
const ALL = manifest.requirements.map((requirement) => requirement.id);

function without<T>(values: readonly T[], ...dropped: readonly T[]): T[] {
	return values.filter((item) => !dropped.includes(item));
}

function resolver(ids: readonly string[]) {
	const allowed = new Set(ids);
	return async (requirement: Requirement): Promise<Resolution> =>
		allowed.has(requirement.id)
			? { resolved: true, lowest: "1.0.0", highest: "1.0.0" }
			: { resolved: false };
}

function textOf(result: BuildResult): string {
	return result.files.map((file) => joinSegments(file.segments)).join("\n");
}

function rows(markdown: string): { packageName: string; range: string; needed: string }[] {
	const start = markdown.indexOf("## Before you start");
	const next = start === -1 ? -1 : markdown.indexOf("\n## ", start + 1);
	const section = markdown.slice(start, next === -1 ? undefined : next);
	const found: { packageName: string; range: string; needed: string }[] = [];
	for (const line of section.split("\n")) {
		const match = /^\| `([^`]+)` \| `([^`]+)` \| (.+) \|$/.exec(line);
		if (!match?.[1] || !match[2] || !match[3]) continue;
		found.push({ packageName: match[1], range: match[2], needed: match[3].trim() });
	}
	return found;
}

function resolvedIds(result: BuildResult, skill: SkillSpec): string[] {
	const kept = result.files
		.filter(
			(file) =>
				file.path.startsWith(`skills/${skill.name}/`) && !file.path.endsWith("/security-rules.md"),
		)
		.flatMap((file) => file.segments.flatMap((segment) => [...segment.ids]));
	return resolvedSet(manifest, skill.requires, kept);
}

let cachedNames: Map<string, Set<string>> | undefined;

function workspaceNames(): Map<string, Set<string>> {
	if (cachedNames) return cachedNames;
	const names = new Map<string, Set<string>>();
	for (const requirement of manifest.requirements) {
		const directory = PACKAGE_DIRS[requirement.package];
		if (!directory) continue;
		names.set(requirement.id, readPublicNames(resolve(SKILLS_ROOT, directory)));
	}
	cachedNames = names;
	return names;
}

function compileAssertions(dir: string, source: string): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(resolve(dir, "api-methods.ts"), source);
	writeFileSync(
		resolve(dir, "tsconfig.json"),
		`${JSON.stringify({ compilerOptions: workspaceApiCheckCompilerOptions(), include: ["api-methods.ts"] }, null, "\t")}\n`,
	);
	execFileSync(resolve(REPO_ROOT, "node_modules/.bin/tsc"), ["-p", resolve(dir, "tsconfig.json")], {
		cwd: dir,
		stdio: "inherit",
	});
}

async function scenario(
	name: string,
	ids: readonly string[],
): Promise<{ result: BuildResult; assertions: string }> {
	const out = resolve(SKILLS_ROOT, `.release/scenario-${name}`);
	const snippets = resolve(SKILLS_ROOT, `.release/snippets-${name}`);
	const checks = resolve(SKILLS_ROOT, `.release/assertions-${name}`);
	try {
		const result = await build({
			mode: "release",
			out,
			src: resolve(SKILLS_ROOT, "src"),
			manifest: resolve(SKILLS_ROOT, "manifest.json"),
			resolver: resolver(ids),
		});
		const body = textOf(result);
		expect(body.includes("<!-- rolebook:requires")).toBe(false);
		expect(body.includes("<!-- /rolebook:requires")).toBe(false);
		expect(forbiddenHits(body)).toEqual([]);
		for (const skill of manifest.skills) {
			if (!result.shipped.includes(skill.name)) continue;
			const file = result.files.find((item) => item.path === `skills/${skill.name}/SKILL.md`);
			const markdown = joinSegments(file?.segments ?? []);
			const expected = resolvedIds(result, skill).map((id) => {
				const requirement = manifest.requirements.find((item) => item.id === id);
				if (!requirement) throw new Error(id);
				return {
					packageName: requirement.package,
					range: requirement.range,
					needed: skill.requires.includes(id) ? "Always" : requirement.label,
				};
			});
			const generated = rows(markdown);
			expect(generated).toEqual(expected);
			expect(generated.map((row) => row.packageName)).toEqual([
				...new Set(generated.map((row) => row.packageName)),
			]);
		}
		const assertions = collectMethodAssertions(
			result.files,
			manifest,
			manifest.requirements,
			workspaceNames(),
		);
		compileAssertions(checks, assertions);
		extractSnippets(out, snippets);
		const tsc = resolve(REPO_ROOT, "node_modules/.bin/tsc");
		for (const skill of result.shipped) {
			execFileSync(tsc, ["-p", resolve(snippets, skill, "tsconfig.json")], { stdio: "inherit" });
		}
		return { result, assertions };
	} finally {
		rmSync(out, { recursive: true, force: true });
		rmSync(snippets, { recursive: true, force: true });
		rmSync(checks, { recursive: true, force: true });
	}
}

test("everything published ships every skill", async () => {
	const { result, assertions } = await scenario("all", ALL);
	expect(result.shipped).toEqual(manifest.skills.map((skill) => skill.name));
	expect(result.shipped).toHaveLength(10);
	const guidance = textOf(result);
	for (const expected of [
		"createBetterAuthCoreBinding",
		"createDrizzleBetterAuthSharing",
		"createPrismaBetterAuthSharing",
		"receivingAudience",
		"BETTER_AUTH_INCOMPATIBLE",
		"scoped npm package",
	])
		expect(guidance).toContain(expected);
	expect(guidance).not.toContain("not on npm yet");
	expect(assertions).toContain('["resourceMovedInTransaction"]');
	expect(assertions).toContain('PolicyAdministration["publish"]');
	expect(assertions).toContain('CustomRoleAdministration["define"]');
	const rules = (skill: string) =>
		joinSegments(
			result.files.find((file) => file.path === `skills/${skill}/references/security-rules.md`)
				?.segments ?? [],
		);
	expect(rules("rolebook-mount-api").includes("With the mounted Sharing API")).toBe(true);
	expect(rules("rolebook-add-screens").includes("With the mounted Sharing API")).toBe(false);
	const mount = joinSegments(
		result.files.find((file) => file.path === "skills/rolebook-mount-api/SKILL.md")?.segments ?? [],
	);
	expect(rows(mount).map((row) => row.packageName)).toEqual([
		"@rolebook/core",
		"@rolebook/sharing",
		"@rolebook/server",
		"@rolebook/http",
		"@rolebook/client",
	]);
});

test("core only ships the four core skills and no Sharing text", async () => {
	const { result, assertions } = await scenario("core", ["core"]);
	expect(result.shipped).toEqual([
		"rolebook-setup",
		"rolebook-write-roles",
		"rolebook-debug-denial",
		"rolebook-launch-review",
	]);
	const body = textOf(result);
	expect(body.includes("Rolebook Sharing")).toBe(false);
	expect(body).not.toContain("createBetterAuthCoreBinding");
	expect(body.includes("@rolebook/sharing")).toBe(false);
	expect(body.includes("@rolebook/server")).toBe(false);
	expect(body.includes("@rolebook/client")).toBe(false);
	expect(body.includes("@rolebook/http")).toBe(false);
	expect(assertions.includes("resourceMovedInTransaction")).toBe(false);
});

test("PostgreSQL local accounts ship without an organization provider", async () => {
	const { result } = await scenario("local-accounts", ["core", "sharing", "sharing-postgres"]);
	expect(result.shipped).toContain("rolebook-add-sharing");
	const identity = joinSegments(
		result.files.find((file) => file.path.endsWith("/identity.md"))?.segments ?? [],
	);
	expect(identity).toContain("createPostgresLocalIdentityAdapter");
	expect(identity).toContain("createPostgresLocalIdentityLifecycle");
	expect(identity).toContain("local.adapterOptions");
	expect(identity).not.toContain("## Better Auth");
	expect(
		result.files.some(
			(file) => file.path === "skills/rolebook-add-sharing/references/independent-groups.md",
		),
	).toBe(true);
});

test("core and sharing without storage, identity, server, or testkit skips every sharing skill", async () => {
	const { result } = await scenario("sharing", ["core", "sharing"]);
	expect(result.shipped).toEqual([
		"rolebook-setup",
		"rolebook-write-roles",
		"rolebook-debug-denial",
		"rolebook-launch-review",
	]);
	expect(result.skipped.map((entry) => entry.name).sort()).toEqual([
		"rolebook-add-screens",
		"rolebook-add-sharing",
		"rolebook-custom-roles",
		"rolebook-mount-api",
		"rolebook-operate-sharing",
		"rolebook-write-adapter",
	]);
});

test("without the HTTP packages the API skill and its rules are skipped", async () => {
	const { result } = await scenario("no-http-api", without(ALL, "http", "server", "client"));
	expect(result.shipped.includes("rolebook-mount-api")).toBe(false);
	expect(result.shipped).toHaveLength(9);
	const body = textOf(result);
	expect(body.includes("@rolebook/server")).toBe(false);
	expect(body.includes("@rolebook/client")).toBe(false);
	expect(body.includes("@rolebook/http")).toBe(false);
	expect(body.includes("With the mounted Sharing API")).toBe(false);
});

test("the server without the client or wire contract mounts the API with no browser section", async () => {
	const { result } = await scenario("server-only", without(ALL, "http", "client"));
	expect(result.shipped.includes("rolebook-mount-api")).toBe(true);
	expect(result.files.some((file) => file.path.endsWith("/client.md"))).toBe(false);
	const mount = joinSegments(
		result.files.find((file) => file.path === "skills/rolebook-mount-api/SKILL.md")?.segments ?? [],
	);
	expect(mount.includes("## Call it from the browser")).toBe(false);
	expect(mount.includes("openapi.json")).toBe(false);
	expect(mount.includes("## Mount it")).toBe(true);
	expect(rows(mount).some((row) => row.packageName === "@rolebook/client")).toBe(false);
	expect(rows(mount).some((row) => row.packageName === "@rolebook/http")).toBe(false);
});

test("without the testkit the adapter skill is skipped", async () => {
	const { result } = await scenario("no-testkit", without(ALL, "sharing-testkit"));
	expect(result.skipped.map((entry) => entry.name)).toEqual(["rolebook-write-adapter"]);
	expect(textOf(result).includes("@rolebook/sharing-testkit")).toBe(false);
});

test("everything except sharing-sqlite omits SQLite files", async () => {
	const { result } = await scenario("no-sqlite", without(ALL, "sharing-sqlite"));
	expect(result.files.some((file) => file.path.endsWith("/sqlite.md"))).toBe(false);
	const sharing = joinSegments(
		result.files.find((file) => file.path === "skills/rolebook-add-sharing/SKILL.md")?.segments ??
			[],
	);
	expect(sharing.includes("this skill has no SQLite team fences")).toBe(false);
	expect(sharing).not.toContain("When using SQLite");
	expect(textOf(result)).not.toContain('"sqlitePeers"');
	const checklist = joinSegments(
		result.files.find((file) => file.path.endsWith("/checklist.md"))?.segments ?? [],
	);
	expect(checklist.includes("remote libSQL")).toBe(false);
	expect(checklist.includes("createPostgresWorkspaceRoleAuthorizationFactFence")).toBe(true);
});

test("everything except sharing-postgres keeps the SQLite teams stop and launch item 14", async () => {
	const { result } = await scenario("no-postgres", without(ALL, "sharing-postgres"));
	expect(textOf(result)).toContain("When using SQLite");
	expect(textOf(result)).toContain("`@rolebook/better-auth` `>=1.3.0 <2.0.0`");
	expect(textOf(result)).toContain("createBetterAuthCoreBinding");
	expect(textOf(result)).not.toContain("createDrizzleBetterAuthSharing");
	expect(textOf(result)).not.toContain("receivingAudience");
	expect(result.files.some((file) => file.path.endsWith("/teams-better-auth.md"))).toBe(false);
	expect(result.files.some((file) => file.path.endsWith("/teams-sql.md"))).toBe(false);
	const sharing = joinSegments(
		result.files.find((file) => file.path === "skills/rolebook-add-sharing/SKILL.md")?.segments ??
			[],
	);
	expect(sharing.includes("this skill has no SQLite team fences")).toBe(true);
	expect(sharing).not.toContain("identity.md#local-accounts");
	expect(sharing).not.toContain("references/independent-groups.md");
	expect(result.files.some((file) => file.path.endsWith("/independent-groups.md"))).toBe(false);
	const identity = joinSegments(
		result.files.find((file) => file.path.endsWith("/identity.md"))?.segments ?? [],
	);
	expect(identity).not.toContain("createPostgresLocalIdentityAdapter");
	expect(identity).not.toContain("createPostgresLocalIdentityLifecycle");
	expect(rows(sharing).some((row) => row.packageName === "@rolebook/teams")).toBe(true);
	const checklist = joinSegments(
		result.files.find((file) => file.path.endsWith("/checklist.md"))?.segments ?? [],
	);
	expect(checklist.includes("remote libSQL")).toBe(true);
	expect(checklist.includes("createPostgresWorkspaceRoleAuthorizationFactFence")).toBe(false);
	expect(result.files.some((file) => file.path.endsWith("/postgres.md"))).toBe(false);
	expect(
		result.files.some((file) => file.path === "skills/rolebook-custom-roles/references/sqlite.md"),
	).toBe(true);
	expect(
		result.files.some(
			(file) => file.path === "skills/rolebook-operate-sharing/references/sqlite.md",
		),
	).toBe(true);
});

test("everything except sharing-better-auth drops that adapter and its teams file", async () => {
	const { result } = await scenario("no-better-auth", without(ALL, "sharing-better-auth"));
	expect(result.files.some((file) => file.path.endsWith("/teams-better-auth.md"))).toBe(false);
	const identity = joinSegments(
		result.files.find((file) => file.path.endsWith("/identity.md"))?.segments ?? [],
	);
	expect(identity.includes("## Better Auth")).toBe(false);
	expect(identity.includes("## Clerk")).toBe(true);
	expect(identity.includes("## WorkOS")).toBe(true);
});

test("resolved set lists each required and additional id once", () => {
	expect(
		resolvedSet(
			manifest,
			["sharing", "core", "sharing"],
			["teams", "sharing-postgres", "teams", "core", "sharing-postgres"],
		),
	).toEqual(["core", "sharing", "sharing-postgres", "teams"]);
});

test("everything except teams drops every teams section", async () => {
	const { result } = await scenario("no-teams", without(ALL, "teams"));
	expect(result.files.some((file) => file.path.includes("teams-"))).toBe(false);
	const sharing = joinSegments(
		result.files.find((file) => file.path === "skills/rolebook-add-sharing/SKILL.md")?.segments ??
			[],
	);
	expect(sharing.includes("this skill has no SQLite team fences")).toBe(false);
	expect(rows(sharing).some((row) => row.packageName === "@rolebook/teams")).toBe(false);
});
