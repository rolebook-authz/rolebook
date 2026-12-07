import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { build, main } from "../scripts/build.js";
import {
	BuildFailure,
	type Requirement,
	type Resolution,
	SKILLS_ROOT,
} from "../scripts/lib/manifest.js";
import { joinSegments } from "../scripts/lib/markdown.js";
import { classifyNpmView } from "../scripts/lib/requirements.js";

const fixture = resolve(SKILLS_ROOT, "tests/fixtures/gating");
const published = new Set(["core", "kept"]);

function resolver(requirement: Requirement): Promise<Resolution> {
	if (!published.has(requirement.id)) return Promise.resolve({ resolved: false });
	return Promise.resolve({ resolved: true, lowest: "1.0.0", highest: "1.0.0" });
}

test("unresolved requires and an empty requiresAny group drop the skill", async () => {
	const out = resolve(SKILLS_ROOT, ".release/gating");
	try {
		const result = await build({
			mode: "workspace",
			out,
			src: resolve(fixture, "src"),
			manifest: resolve(fixture, "manifest.json"),
			resolver,
			checkApis: false,
		});
		expect(result.shipped).toEqual(["rolebook-keep", "rolebook-gate"]);
		expect(result.skipped.map((entry) => entry.name).sort()).toEqual([
			"rolebook-drop-any",
			"rolebook-drop-requires",
		]);
		const gate = joinSegments(
			result.files.find((file) => file.path === "skills/rolebook-gate/SKILL.md")?.segments ?? [],
		);
		expect(gate).toContain("Kept text");
		expect(gate).not.toContain("Gone text");
		expect(gate).not.toContain("<!-- rolebook:requires");
		expect(gate).not.toContain("<!-- /rolebook:requires");
		expect(result.files.some((file) => file.path.endsWith("/references/kept.md"))).toBe(true);
		expect(result.files.some((file) => file.path.endsWith("/references/gone.md"))).toBe(false);
		const kept = joinSegments(
			result.files.find((file) => file.path.endsWith("/references/kept.md"))?.segments ?? [],
		);
		expect(kept).toContain("Kept reference");
		expect(kept).not.toContain("rolebook:requires");
		const rules = joinSegments(
			result.files.find((file) => file.path === "skills/rolebook-keep/references/security-rules.md")
				?.segments ?? [],
		);
		expect(rules).toContain("Identity comes from the server session");
		expect(rules).not.toContain("With Rolebook Sharing");
		expect(rules).not.toContain("With the mounted Sharing API");
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});

test("unclosed and nested gates fail", async () => {
	for (const name of ["unclosed", "nested"] as const) {
		const out = resolve(SKILLS_ROOT, `.release/gating-${name}`);
		try {
			await expect(
				build({
					mode: "workspace",
					out,
					src: resolve(fixture, name, "src"),
					manifest: resolve(fixture, name, "manifest.json"),
					resolver,
					checkApis: false,
				}),
			).rejects.toBeInstanceOf(BuildFailure);
		} finally {
			rmSync(out, { recursive: true, force: true });
		}
	}
});

test("release mode with nothing to ship exits 1", async () => {
	const out = resolve(SKILLS_ROOT, ".release/gating-empty");
	try {
		await expect(
			build({
				mode: "release",
				out,
				src: resolve(fixture, "src"),
				manifest: resolve(fixture, "manifest.json"),
				resolver: async () => ({ resolved: false }),
				checkApis: false,
			}),
		).rejects.toThrow(/zero skills/);
		expect(await main(["--mode", "nope"])).toBe(1);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});

test("an npm error other than 404 aborts", () => {
	expect(classifyNpmView(1, "", "npm ERR! code E404\n404 Not Found")).toBe("unpublished");
	expect(() => classifyNpmView(1, "", "npm ERR! code ECONNRESET")).toThrow(BuildFailure);
	expect(() => classifyNpmView(0, "not-json", "")).toThrow(BuildFailure);
});
