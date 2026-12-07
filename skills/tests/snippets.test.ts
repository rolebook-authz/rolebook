import { expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_ROOT, SKILLS_ROOT } from "../scripts/lib/manifest.js";
import { fenceInstallsRolebook, fencesOf } from "../scripts/lib/markdown.js";

// These tests spawn tsc, bun and oxfmt. A CI runner needs more than Bun's 5 s default.
setDefaultTimeout(60_000);

const SPEC_GLOBALS = `declare interface AppSession {
	readonly userId: string;
	readonly tenantId: string;
}
declare function getSession(request: Request): Promise<AppSession | null>;
declare interface AssignmentRow {
	role: string;
	scope_type: string;
	scope_id: string;
	applies_to: "self" | "descendants";
	created_at: Date;
}
declare function loadAssignmentRows(input: { tenantId: string; userId: string }): Promise<AssignmentRow[]>;
declare interface ProjectRow {
	id: string;
	workspace_id: string;
	owner_id: string;
	status: string;
	title: string;
}
declare function loadProjectRow(input: { tenantId: string; id: string }): Promise<ProjectRow | undefined>;
declare function updateProjectTitle(input: { tenantId: string; id: string; title: string }): Promise<void>;
declare function deliverInvitation(input: {
	readonly tenantId: string;
	readonly projectId: string;
	readonly invitationId: string;
	readonly recipientUserId: string;
	readonly token: string;
}): Promise<void>;
declare const executor: import("@rolebook/sharing-postgres").ParameterizedSqlExecutor;
declare const betterAuthDirectory: import("@rolebook/sharing-better-auth").BetterAuthDirectoryReader;
declare const clerkDirectory: import("@rolebook/sharing-clerk").ClerkDirectoryReader;
declare const workosDirectory: import("@rolebook/sharing-workos").WorkOSDirectoryReader;
`;

function format(text: string): string {
	return execFileSync(
		resolve(REPO_ROOT, "node_modules/.bin/oxfmt"),
		["--stdin-filepath=snippet-globals.d.ts"],
		{
			input: text,
			encoding: "utf8",
		},
	);
}

test("snippets typecheck, json parses, and install fences stay in Before you start", () => {
	const tsc = resolve(REPO_ROOT, "node_modules/.bin/tsc");
	const snippets = resolve(SKILLS_ROOT, ".snippets");
	for (const name of readdirSync(snippets)) {
		execFileSync(tsc, ["-p", resolve(snippets, name, "tsconfig.json")], { stdio: "inherit" });
	}
	const dist = resolve(SKILLS_ROOT, "dist/skills");
	for (const skill of readdirSync(dist)) {
		const files = [resolve(dist, skill, "SKILL.md")];
		for (const name of readdirSync(resolve(dist, skill, "references"))) {
			if (name.endsWith(".md")) files.push(resolve(dist, skill, "references", name));
		}
		for (const file of files) {
			const text = readFileSync(file, "utf8");
			const lines = text.split("\n");
			let searchFrom = 0;
			for (const fence of fencesOf(text)) {
				if (fence.lang === "json") JSON.parse(fence.body);
				const start = lines.findIndex(
					(line, index) =>
						index >= searchFrom && line.startsWith("```") && line.slice(3).trim() === fence.info,
				);
				searchFrom = start + 1;
				if (fence.lang === "ts" && fence.noCheck) {
					let index = start - 1;
					while (index >= 0 && (lines[index] ?? "").trim() === "") index -= 1;
					const paragraph: string[] = [];
					while (index >= 0 && (lines[index] ?? "").trim() !== "") {
						paragraph.unshift(lines[index] ?? "");
						index -= 1;
					}
					expect(paragraph.join("\n").trim().startsWith("Do not:")).toBe(true);
				}
				const before = text.indexOf("## Before you start");
				const next = before === -1 ? -1 : text.indexOf("\n## ", before + 1);
				const inside =
					before !== -1 &&
					text.indexOf(fence.body) > before &&
					(next === -1 || text.indexOf(fence.body) < next);
				if (!inside) expect(fenceInstallsRolebook(fence.body)).toBe(false);
			}
		}
	}
	execFileSync("bun", ["test", "./.snippets/rolebook-write-roles/authz/policy.test.ts"], {
		cwd: SKILLS_ROOT,
		stdio: "inherit",
	});
	execFileSync("bun", ["test", "./.snippets/rolebook-custom-roles/authz/custom-roles.test.ts"], {
		cwd: SKILLS_ROOT,
		stdio: "inherit",
	});
});

test("snippet globals match the spec up to formatting", () => {
	const file = readFileSync(resolve(SKILLS_ROOT, "tests/snippet-globals.d.ts"), "utf8");
	expect(format(file)).toBe(format(SPEC_GLOBALS));
});
