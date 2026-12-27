import { expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, relative, resolve } from "node:path";
import { build } from "../scripts/build.js";
import * as exportsModule from "../scripts/lib/exports.js";
import {
	CANONICAL_SKILLS,
	loadManifest,
	PACKAGE_DIRS,
	REPO_ROOT,
	SKILLS_ROOT,
} from "../scripts/lib/manifest.js";

function filesIn(dir: string): Map<string, Buffer> {
	const found = new Map<string, Buffer>();
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const path = resolve(current, entry.name);
			if (entry.isDirectory()) walk(path);
			else found.set(relative(dir, path).split("\\").join("/"), readFileSync(path));
		}
	};
	walk(dir);
	return found;
}

test("dist is the plugin bundle and a second build matches it", async () => {
	const dist = resolve(SKILLS_ROOT, "dist");
	const again = resolve(SKILLS_ROOT, ".release/byte-compare");
	try {
		await build({
			mode: "workspace",
			out: again,
			src: resolve(SKILLS_ROOT, "src"),
			manifest: resolve(SKILLS_ROOT, "manifest.json"),
		});
		const left = filesIn(dist);
		const right = filesIn(again);
		expect([...left.keys()].sort()).toEqual([...right.keys()].sort());
		for (const [path, bytes] of left) expect(right.get(path)?.equals(bytes)).toBe(true);
		const expected = new Set([
			".plugin/plugin.json",
			".claude-plugin/plugin.json",
			".claude-plugin/marketplace.json",
			"REQUIREMENTS.json",
			"README.md",
			"LICENSE",
			"NOTICE",
		]);
		for (const name of CANONICAL_SKILLS) {
			expected.add(`skills/${name}/SKILL.md`);
			expected.add(`skills/${name}/references/security-rules.md`);
			for (const entry of readdirSync(resolve(SKILLS_ROOT, "src", name, "references"))) {
				if (entry.endsWith(".md")) expected.add(`skills/${name}/references/${entry}`);
			}
		}
		expect([...left.keys()].sort()).toEqual([...expected].sort());
		expect(left.has(".mcp.json")).toBe(false);
		expect(readFileSync(resolve(dist, "LICENSE"))).toEqual(
			readFileSync(resolve(REPO_ROOT, "LICENSE")),
		);
		expect(readFileSync(resolve(dist, "NOTICE"))).toEqual(
			readFileSync(resolve(REPO_ROOT, "NOTICE")),
		);
		expect(readFileSync(resolve(SKILLS_ROOT, "LICENSE"))).toEqual(
			readFileSync(resolve(REPO_ROOT, "LICENSE")),
		);
		expect(readFileSync(resolve(SKILLS_ROOT, "NOTICE"))).toEqual(
			readFileSync(resolve(REPO_ROOT, "NOTICE")),
		);
		const plugin = JSON.parse(readFileSync(resolve(dist, ".plugin/plugin.json"), "utf8")) as {
			name: string;
			license: string;
		};
		const claude = JSON.parse(readFileSync(resolve(dist, ".claude-plugin/plugin.json"), "utf8"));
		expect(claude).toEqual(plugin);
		expect(Object.keys(plugin)).toEqual([
			"name",
			"version",
			"description",
			"author",
			"homepage",
			"repository",
			"license",
			"keywords",
		]);
		expect(plugin.name).toBe("rolebook");
		expect(plugin.license).toBe("Apache-2.0");
		const requirements = JSON.parse(readFileSync(resolve(dist, "REQUIREMENTS.json"), "utf8")) as {
			mode: string;
			resolved: Record<string, { lowest: string; highest: string }>;
		};
		expect(requirements.mode).toBe("workspace");
		for (const versions of Object.values(requirements.resolved)) {
			expect(versions.lowest).toBe(versions.highest);
		}
		const marketplace = JSON.parse(
			readFileSync(resolve(dist, ".claude-plugin/marketplace.json"), "utf8"),
		) as {
			name: string;
			owner: { name: string };
			plugins: { name: string; source: string }[];
		};
		expect(marketplace.name).toBe("rolebook");
		expect(marketplace.owner.name).toBe("Amakinto");
		expect(marketplace.plugins[0]?.source).toBe("./");
		const readme = readFileSync(resolve(dist, "README.md"), "utf8");
		expect(readme).toContain("npx plugins@1.3.6 add rolebook-authz/rolebook-skills");
		expect(readme).toContain("npx skills@1.7.4 add rolebook-authz/rolebook-skills");
		expect(readme.includes("rolebook/skills")).toBe(false);
		expect(/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+/.test(readme)).toBe(true);
		const owners = readme.match(/[A-Z][A-Za-z0-9-]*\/[A-Za-z0-9._-]+/g) ?? [];
		expect(owners.every((owner) => owner === "rolebook-authz/rolebook-skills")).toBe(true);
		const setupRules = readFileSync(
			resolve(dist, "skills/rolebook-setup/references/security-rules.md"),
			"utf8",
		);
		const sharingRules = readFileSync(
			resolve(dist, "skills/rolebook-add-sharing/references/security-rules.md"),
			"utf8",
		);
		expect(setupRules.includes("With Rolebook Sharing")).toBe(false);
		expect(sharingRules.includes("With Rolebook Sharing")).toBe(true);
		const tree = execFileSync("find", [dist, "-type", "f"], { encoding: "utf8" });
		expect(tree.includes("skills/rolebook-setup/SKILL.md")).toBe(true);
		expect(tree.includes("REQUIREMENTS.json")).toBe(true);
	} finally {
		rmSync(again, { recursive: true, force: true });
	}
});

test("a build reads each package once and prepares each mention matcher once", async () => {
	const out = resolve(SKILLS_ROOT, ".release/build-counts");
	const manifest = resolve(SKILLS_ROOT, "manifest.json");
	const read = spyOn(exportsModule, "readPublicNames");
	const NativeRegExp = globalThis.RegExp;
	const patterns: string[] = [];
	globalThis.RegExp = new Proxy(NativeRegExp, {
		construct(target, args: [string, string?], newTarget) {
			patterns.push(String(args[0]));
			return Reflect.construct(target, args, newTarget);
		},
	});
	try {
		await build({
			mode: "release",
			out,
			src: resolve(SKILLS_ROOT, "src"),
			manifest,
			resolver: async () => ({ resolved: true, lowest: "1.0.0", highest: "1.0.0" }),
		});
		expect(read.mock.calls.map(([root]) => root)).toEqual(
			loadManifest(manifest).requirements.map((item) =>
				resolve(SKILLS_ROOT, PACKAGE_DIRS[item.package] ?? ""),
			),
		);
	} finally {
		globalThis.RegExp = NativeRegExp;
		read.mockRestore();
		rmSync(out, { recursive: true, force: true });
	}
	const matchers = patterns.filter((source) => /\(\?!\[\\w[$-]?\]\)$/.test(source));
	expect(matchers).toContain("@rolebook/core(?![\\w-])");
	expect(matchers).toContain("(?<![\\w])PostgreSQL(?![\\w])");
	expect(matchers).toContain("(?<![\\w$])createAuthorizer(?![\\w$])");
	expect(matchers).toHaveLength(new Set(matchers).size);
});

test("a symlinked output ancestor cannot delete a directory outside skills/", async () => {
	const external = mkdtempSync(resolve(tmpdir(), "rolebook-skills-outside-"));
	const linkRel = `.release/containment-${basename(external)}`;
	const link = resolve(SKILLS_ROOT, linkRel);
	const victim = resolve(external, "victim");
	mkdirSync(resolve(SKILLS_ROOT, ".release"), { recursive: true });
	mkdirSync(victim, { recursive: true });
	writeFileSync(resolve(victim, "marker.txt"), "keep\n");
	symlinkSync(external, link);
	try {
		await expect(
			build({
				mode: "workspace",
				out: `${linkRel}/victim`,
				src: resolve(SKILLS_ROOT, "tests/fixtures/gating/src"),
				manifest: resolve(SKILLS_ROOT, "tests/fixtures/gating/manifest.json"),
				resolver: async () => ({ resolved: false }),
				checkApis: false,
			}),
		).rejects.toThrow(/output directory must stay inside skills/);
		expect(readFileSync(resolve(victim, "marker.txt"), "utf8")).toBe("keep\n");
	} finally {
		rmSync(link, { force: true });
		rmSync(external, { recursive: true, force: true });
	}
});
