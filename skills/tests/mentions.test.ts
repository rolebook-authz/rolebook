import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "../scripts/build.js";
import { readPublicNames } from "../scripts/lib/exports.js";
import {
	CANONICAL_SKILLS,
	loadManifest,
	PACKAGE_DIRS,
	type Requirement,
	type Resolution,
	SKILLS_ROOT,
} from "../scripts/lib/manifest.js";
import { resolvedSet } from "../scripts/lib/markdown.js";
import { assertMentions, sourceSegments, workspaceExportIndex } from "../scripts/lib/mentions.js";

const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
const index = workspaceExportIndex(manifest.requirements);
const known = new Set(manifest.requirements.map((requirement) => requirement.id));

test("public exports include the names the skills teach", () => {
	const names = (packageName: string) =>
		readPublicNames(resolve(SKILLS_ROOT, PACKAGE_DIRS[packageName] ?? ""));
	const rolebook = names("@rolebook/core");
	expect(rolebook.has("createAuthorizer")).toBe(true);
	expect(rolebook.has("definePolicy")).toBe(true);
	expect(rolebook.has("trustedResource")).toBe(true);
	const sharing = names("@rolebook/sharing");
	expect(sharing.has("createSharing")).toBe(true);
	expect(sharing.has("TenantSharing")).toBe(true);
	expect(names("@rolebook/sharing-postgres").has("createPostgresSharingAdapter")).toBe(true);
	expect(names("@rolebook/sharing-sqlite").has("createBunSqliteExecutor")).toBe(true);
	expect(names("@rolebook/better-auth").has("createBetterAuthCoreBinding")).toBe(true);
	const teams = names("@rolebook/teams");
	expect(teams.has("withTeams")).toBe(true);
	expect(teams.has("createBetterAuthTeamFences")).toBe(true);
	expect(sharing.has("createVersionedSharing")).toBe(true);
	expect(sharing.has("CUSTOM_ROLE_LABEL")).toBe(true);
	expect(names("@rolebook/sharing-postgres").has("createPostgresPolicyFence")).toBe(true);
	expect(names("@rolebook/sharing-sqlite").has("createSqlitePolicyStore")).toBe(true);
	const server = names("@rolebook/server");
	expect(server.has("createSharingHandler")).toBe(true);
	expect(server.has("createSharingHonoHandler")).toBe(true);
	expect(server.has("createSharingRouteHandlers")).toBe(true);
	const client = names("@rolebook/client");
	expect(client.has("createSharingClient")).toBe(true);
	expect(client.has("createIdempotencyKey")).toBe(true);
	expect(client.has("SharingHttpError")).toBe(true);
	expect(names("@rolebook/http").has("SHARING_OPERATIONS")).toBe(true);
	expect(names("@rolebook/sharing-testkit").has("sharingAdapterContract")).toBe(true);
});

test("source mentions are covered by requires or by the block that contains them", () => {
	for (const name of CANONICAL_SKILLS) {
		const skill = manifest.skills.find((item) => item.name === name);
		if (!skill) throw new Error(name);
		const files = [resolve(SKILLS_ROOT, "src", name, "SKILL.md")];
		for (const entry of readdirSync(resolve(SKILLS_ROOT, "src", name, "references"))) {
			if (entry.endsWith(".md")) files.push(resolve(SKILLS_ROOT, "src", name, "references", entry));
		}
		files.push(resolve(SKILLS_ROOT, "shared/security-rules.md"));
		for (const file of files) {
			const segments = sourceSegments(readFileSync(file, "utf8"), file, known);
			assertMentions(file, segments, skill.requires, skill.requires, manifest.requirements, index);
		}
	}
});

function published(ids: readonly string[]) {
	const allowed = new Set(ids);
	return async (requirement: Requirement): Promise<Resolution> =>
		allowed.has(requirement.id)
			? { resolved: true, lowest: "1.0.0", highest: "1.0.0" }
			: { resolved: false };
}

const ALL = manifest.requirements.map((requirement) => requirement.id);
const without = (...ids: readonly string[]) => ALL.filter((id) => !ids.includes(id));

const scenarios: Record<string, readonly string[]> = {
	all: ALL,
	core: ["core"],
	sharing: ["core", "sharing"],
	"no-sqlite": without("sharing-sqlite"),
	"no-postgres": without("sharing-postgres"),
	"no-better-auth": without("sharing-better-auth"),
	"no-teams": without("teams"),
	"no-http-api": without("http", "server", "client"),
	"server-only": without("http", "client"),
	"no-testkit": without("sharing-testkit"),
};

test("every requirement is in the all scenario", () => {
	expect([...ALL].sort()).toEqual(
		[
			"core",
			"sharing",
			"sharing-postgres",
			"sharing-sqlite",
			"better-auth",
			"sharing-better-auth",
			"sharing-clerk",
			"sharing-workos",
			"teams",
			"http",
			"server",
			"client",
			"sharing-testkit",
		].sort(),
	);
});

test("release-mode output mentions stay inside the resolved set", async () => {
	for (const [name, ids] of Object.entries(scenarios)) {
		const out = resolve(SKILLS_ROOT, `.release/mentions-${name}`);
		try {
			const result = await build({
				mode: "release",
				out,
				src: resolve(SKILLS_ROOT, "src"),
				manifest: resolve(SKILLS_ROOT, "manifest.json"),
				resolver: published(ids),
			});
			for (const file of result.files) {
				if (!file.path.endsWith(".md") || !file.path.startsWith("skills/")) continue;
				const skillName = /^skills\/([^/]+)\//.exec(file.path)?.[1];
				const skill = manifest.skills.find((item) => item.name === skillName);
				if (!skill) continue;
				const kept = result.files
					.filter(
						(item) =>
							item.path.startsWith(`skills/${skill.name}/`) &&
							!item.path.endsWith("/security-rules.md"),
					)
					.flatMap((item) => item.segments.flatMap((segment) => [...segment.ids]));
				assertMentions(
					file.path,
					file.segments,
					skill.requires,
					resolvedSet(manifest, skill.requires, kept),
					manifest.requirements,
					index,
				);
			}
			expect(result.shipped.length).toBeGreaterThan(0);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	}
});
