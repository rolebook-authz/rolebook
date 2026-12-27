import { expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "../scripts/build.js";
import * as exportsModule from "../scripts/lib/exports.js";
import {
	CANONICAL_SKILLS,
	loadManifest,
	PACKAGE_DIRS,
	type Requirement,
	type Resolution,
	SKILLS_ROOT,
} from "../scripts/lib/manifest.js";
import { resolvedSet } from "../scripts/lib/markdown.js";
import {
	assertMentions,
	collectPublicNames,
	exportIndex,
	sourceSegments,
	uncoveredMentions,
	workspacePackageRoot,
} from "../scripts/lib/mentions.js";

const manifest = loadManifest(resolve(SKILLS_ROOT, "manifest.json"));
const index = exportIndex(
	manifest.requirements,
	collectPublicNames(manifest.requirements, workspacePackageRoot),
);
const known = new Set(manifest.requirements.map((requirement) => requirement.id));

test("public exports include the names the skills teach", () => {
	const names = (packageName: string) =>
		exportsModule.readPublicNames(resolve(SKILLS_ROOT, PACKAGE_DIRS[packageName] ?? ""));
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
			assertMentions(file, segments, skill.requires, skill.requires, index);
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
					index,
				);
			}
			expect(result.shipped.length).toBeGreaterThan(0);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	}
});

function requirement(id: string, words: readonly string[] = []): Requirement {
	return { id, package: `@demo/${id}`, range: ">=1.0.0 <2.0.0", label: id, words };
}

const demoRequirements = [
	requirement("core"),
	requirement("store", ["Store", "Big Store"]),
	requirement("store-extra"),
];
const demoIndex = exportIndex(
	demoRequirements,
	new Map([
		["core", new Set(["rolebook", "createThing", "sharedName", "$dollar", "short"])],
		["store", new Set(["createThingStore", "sharedName"])],
		["store-extra", new Set(["sharedName", "ExtraOnly"])],
	]),
);

function uncovered(
	text: string,
	options: { requires?: string[]; ids?: string[]; resolved?: string[] } = {},
) {
	return uncoveredMentions(
		[{ text, ids: options.ids ?? [] }],
		options.requires ?? [],
		options.resolved ?? [],
		demoIndex,
	);
}

test("an exported name is covered by any of its owners and reports all of them", () => {
	const ids = ["core", "store", "store-extra"];
	expect(uncovered("Use sharedName.")).toEqual([{ text: "sharedName", ids }]);
	for (const id of ids) expect(uncovered("Use sharedName.", { requires: [id] })).toEqual([]);
	expect(uncovered("Use sharedName.", { ids: ["store-extra"] })).toEqual([]);
});

test("diagnostics list packages, then words, then exports, longest package and word first", () => {
	const text =
		"ExtraOnly createThing Store and Big Store with @demo/core, @demo/store and @demo/store-extra";
	expect(uncovered(text)).toEqual([
		{ text: "@demo/store-extra", ids: ["store-extra"] },
		{ text: "@demo/store", ids: ["store"] },
		{ text: "@demo/core", ids: ["core"] },
		{ text: "Big Store", ids: ["store"] },
		{ text: "Store", ids: ["store"] },
		{ text: "createThing", ids: ["core"] },
		{ text: "ExtraOnly", ids: ["store-extra"] },
	]);
	expect(() => assertMentions("a.md", [{ text, ids: [] }], ["core"], [], demoIndex)).toThrow(
		"a.md: uncovered mention: @demo/store-extra, @demo/store, Big Store, Store, ExtraOnly",
	);
});

test("overlapping names, `$` boundaries and short names do not add mentions", () => {
	expect(uncovered("createThingStore")).toEqual([{ text: "createThingStore", ids: ["store"] }]);
	expect(uncovered("$dollar")).toEqual([{ text: "$dollar", ids: ["core"] }]);
	expect(uncovered("$$dollar $dollar$ a$dollar createThing$ $createThing")).toEqual([]);
	expect(uncovered("short @demo/storefront Stores")).toEqual([]);
});

test("`rolebook` is a mention only when it is called, in prose and in fenced code", () => {
	expect(uncovered("rolebook, rolebook-setup and rolebook.dev")).toEqual([]);
	const call = { text: "rolebook", ids: ["core"] };
	expect(uncovered("Pass `rolebook()` or rolebook ({}) to plugins.")).toEqual([call, call]);
	expect(uncovered("```ts\nplugins: [rolebook({})]\ncreateThing();\n```\n")).toEqual([
		call,
		{ text: "createThing", ids: ["core"] },
	]);
});

test("resolved ids cover only the before-start section, in every segment", () => {
	const text = "ExtraOnly\n## Before you start\nExtraOnly\n## Next\nExtraOnly\n";
	const hit = { text: "ExtraOnly", ids: ["store-extra"] };
	expect(uncovered(text)).toEqual([hit, hit, hit]);
	expect(uncovered(text, { resolved: ["store-extra"] })).toEqual([hit, hit]);
	expect(uncovered("ExtraOnly", { resolved: ["store-extra"] })).toEqual([hit]);
	const segments = [
		{ text, ids: ["store-extra"] },
		{ text, ids: [] },
	];
	expect(uncoveredMentions(segments, [], ["store-extra"], demoIndex)).toEqual([hit, hit]);
});

test("matchers keep no position between scans, including nested ones", () => {
	const segments = [{ text: "createThing createThing", ids: [] }];
	const hit = { text: "createThing", ids: ["core"] };
	const nested: unknown[] = [];
	for (const { pattern } of demoIndex.matchers) {
		for (const _ of "createThing createThing".matchAll(pattern)) {
			nested.push(uncoveredMentions(segments, [], [], demoIndex));
		}
	}
	expect(nested).toEqual([
		[hit, hit],
		[hit, hit],
	]);
	expect(demoIndex.matchers.every(({ pattern }) => pattern.lastIndex === 0)).toBe(true);
});

test("requirements that share a package root read it once, and each collection reads again", () => {
	const read = spyOn(exportsModule, "readPublicNames").mockImplementation(
		(root) => new Set([`From${root}`]),
	);
	try {
		const collect = () =>
			collectPublicNames(demoRequirements, ({ id }) =>
				id === "store-extra" ? undefined : "SharedRoot",
			);
		expect([...collect()]).toEqual([
			["core", new Set(["FromSharedRoot"])],
			["store", new Set(["FromSharedRoot"])],
		]);
		expect(read).toHaveBeenCalledTimes(1);
		collect();
		expect(read).toHaveBeenCalledTimes(2);
	} finally {
		read.mockRestore();
	}
});
