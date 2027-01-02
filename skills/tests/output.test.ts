import { expect, test } from "bun:test";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { build } from "../scripts/build.js";
import { extractInstalledSnippets, extractSnippets } from "../scripts/extract-snippets.js";
import { SKILLS_ROOT } from "../scripts/lib/manifest.js";

for (const kind of ["bundle", "snippets"] as const) {
	test(`${kind} refuses output overlapping inputs, symlinks and unrelated files`, async () => {
		mkdirSync(resolve(SKILLS_ROOT, ".release"), { recursive: true });
		const dir = mkdtempSync(resolve(SKILLS_ROOT, ".release/output-"));
		const outside = mkdtempSync(resolve(tmpdir(), "rolebook-skills-out-"));
		try {
			const container = resolve(dir, "current");
			const src = resolve(container, "src");
			const manifest = resolve(container, "manifest.json");
			if (kind === "bundle") {
				cpSync(resolve(SKILLS_ROOT, "tests/fixtures/gating"), container, { recursive: true });
			} else {
				mkdirSync(resolve(src, "skills/demo/references"), { recursive: true });
				writeFileSync(resolve(src, "skills/demo/SKILL.md"), "# Demo");
			}
			const run = async (out: string) => {
				if (kind === "snippets") return extractSnippets(src, out);
				await build({
					mode: "workspace",
					src,
					manifest,
					out,
					resolver: async () => ({ resolved: false }),
					checkApis: false,
				});
			};
			const keep = resolve(src, "unsaved.txt");
			writeFileSync(keep, "unsaved");
			for (const out of [src, container, resolve(src, "child"), resolve(container, "SRC")]) {
				await expect(run(out)).rejects.toThrow(/overlaps an input/);
				expect(readFileSync(keep, "utf8")).toBe("unsaved");
			}
			expect(existsSync(resolve(src, "child"))).toBe(false);

			const custom = resolve(dir, "custom");
			mkdirSync(custom);
			const marker = resolve(custom, "unsaved.txt");
			writeFileSync(marker, "keep");
			await expect(run(custom)).rejects.toThrow(/must be empty/);
			expect(readFileSync(marker, "utf8")).toBe("keep");
			const link = resolve(dir, "link");
			symlinkSync(outside, link);
			writeFileSync(resolve(outside, "unsaved.txt"), "keep");
			for (const out of [outside, link, resolve(link, "child")]) {
				await expect(run(out)).rejects.toThrow(/must stay inside skills/);
			}
			expect(readFileSync(resolve(outside, "unsaved.txt"), "utf8")).toBe("keep");
			expect(existsSync(resolve(outside, "child"))).toBe(false);

			const empty = resolve(dir, "empty");
			mkdirSync(empty);
			await run(empty);
			expect(
				existsSync(resolve(empty, kind === "bundle" ? "REQUIREMENTS.json" : "demo/tsconfig.json")),
			).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
			rmSync(outside, { recursive: true, force: true });
		}
	});
}

test("dist2 is custom output and invalid inputs leave dist intact", async () => {
	// Give the scripts their own SKILLS_ROOT so even a regression cannot clear the workspace build.
	const root = realpathSync(mkdtempSync(resolve(tmpdir(), "rolebook-skills-build-")));
	try {
		cpSync(resolve(SKILLS_ROOT, "scripts"), resolve(root, "scripts"), { recursive: true });
		const { prepareOutput } = await import(resolve(root, "scripts/lib/output.ts"));
		const { build } = await import(resolve(root, "scripts/build.ts"));
		const custom = resolve(root, "dist2");
		mkdirSync(custom);
		const marker = resolve(custom, "unsaved.txt");
		writeFileSync(marker, "keep");
		expect(() => prepareOutput("bundle", "dist2", [])).toThrow(/must be empty/);
		expect(readFileSync(marker, "utf8")).toBe("keep");
		rmSync(marker);
		expect(prepareOutput("bundle", "dist2", [])).toBe(custom);

		const out = resolve(root, "dist");
		mkdirSync(out);
		const previous = resolve(out, "previous.txt");
		writeFileSync(previous, "keep");
		// The fixture passes resolution. Rendering needs a shared file absent from this scripts-only copy.
		const fixture = resolve(SKILLS_ROOT, "tests/fixtures/gating");
		await expect(
			build({
				mode: "workspace",
				src: resolve(fixture, "src"),
				manifest: resolve(fixture, "manifest.json"),
				out,
				resolver: async () => ({ resolved: false }),
			}),
		).rejects.toThrow(/security-rules\.md/);
		expect(readFileSync(previous, "utf8")).toBe("keep");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("invalid installed snippets leave the destination available for a retry", () => {
	const install = mkdtempSync(resolve(tmpdir(), "rolebook-skills-install-"));
	try {
		const source = resolve(install, "bundle");
		mkdirSync(resolve(source, "skills/demo/references"), { recursive: true });
		const file = resolve(source, "skills/demo/SKILL.md");
		writeFileSync(file, "```ts file=../escape.ts\nconst x = 1;\n```");
		expect(() => extractInstalledSnippets(source, install)).toThrow(/must stay inside the skill/);
		expect(existsSync(resolve(install, ".snippets"))).toBe(false);
		writeFileSync(file, "# Demo");
		extractInstalledSnippets(source, install);
		expect(existsSync(resolve(install, ".snippets/demo/tsconfig.json"))).toBe(true);
	} finally {
		rmSync(install, { recursive: true, force: true });
	}
});

test("a release install can only extract into a fresh snippet directory", () => {
	const install = mkdtempSync(resolve(tmpdir(), "rolebook-skills-install-"));
	try {
		const source = resolve(install, "bundle");
		mkdirSync(resolve(source, "skills/demo/references"), { recursive: true });
		writeFileSync(resolve(source, "skills/demo/SKILL.md"), "# Demo");
		extractInstalledSnippets(source, install);
		const marker = resolve(install, ".snippets/unsaved.txt");
		writeFileSync(marker, "keep");
		expect(() => extractInstalledSnippets(source, install)).toThrow();
		expect(readFileSync(marker, "utf8")).toBe("keep");
	} finally {
		rmSync(install, { recursive: true, force: true });
	}
});
