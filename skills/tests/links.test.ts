import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "../scripts/build.js";
import { SKILLS_ROOT } from "../scripts/lib/manifest.js";
import { headingSlugs, joinSegments, linksIn } from "../scripts/lib/markdown.js";

test("dist links stay inside the skill and match headings", async () => {
	const out = resolve(SKILLS_ROOT, ".release/links");
	try {
		const result = await build({
			mode: "workspace",
			out,
			src: resolve(SKILLS_ROOT, "src"),
			manifest: resolve(SKILLS_ROOT, "manifest.json"),
		});
		const markdown = result.files.filter((file) => file.path.endsWith(".md"));
		for (const file of markdown) {
			const text = joinSegments(file.segments);
			for (const segment of file.segments) {
				for (const link of linksIn(segment.text, segment.ids)) {
					if (link.href.startsWith("http")) {
						expect(
							link.href.startsWith("https://rolebook.dev/") ||
								link.href.startsWith("https://github.com/rolebook-authz/rolebook-skills"),
						).toBe(true);
					}
				}
			}
			expect(/github\.com\/rolebook-authz\/rolebook(?!-)/.test(text)).toBe(false);
		}
		const identity = markdown.find((file) => file.path.endsWith("/identity.md"));
		const slugs = headingSlugs(joinSegments(identity?.segments ?? []));
		expect(slugs.has("local-accounts")).toBe(true);
		expect(slugs.has("better-auth")).toBe(true);
		expect(slugs.has("clerk")).toBe(true);
		expect(slugs.has("workos")).toBe(true);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});
