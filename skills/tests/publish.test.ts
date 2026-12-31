import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { hashArtifact } from "../scripts/lib/artifact.js";
import { assertSafeSkillsClone, copyVerifiedBundle } from "../scripts/publish.js";

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function cloneWithKeep(root: string): string {
	const dest = resolve(root, "clone");
	mkdirSync(resolve(dest, ".git"), { recursive: true });
	writeFileSync(resolve(dest, ".git", "HEAD"), "ref\n");
	writeFileSync(resolve(dest, "KEEP"), "stay\n");
	return dest;
}

function untouched(dest: string): void {
	expect(readFileSync(resolve(dest, "KEEP"), "utf8")).toBe("stay\n");
	expect(readFileSync(resolve(dest, ".git", "HEAD"), "utf8")).toBe("ref\n");
}

test("extra symlinks fail receipt creation and verification before the clone changes", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const dist = resolve(root, "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(resolve(dist, "README.md"), "hello\n");
		const expected = hashArtifact(dist);
		symlinkSync(resolve(dist, "README.md"), resolve(dist, ".mcp.json"));
		expect(() => hashArtifact(dist)).toThrow(/symlinks are not allowed/);
		const dest = cloneWithKeep(root);
		expect(() => copyVerifiedBundle(dist, dest, expected)).toThrow(/symlinks are not allowed/);
		untouched(dest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a symlinked artifact root is rejected before the clone changes", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const real = resolve(root, "real");
		mkdirSync(real, { recursive: true });
		writeFileSync(resolve(real, "README.md"), "hello\n");
		const expected = hashArtifact(real);
		const link = resolve(root, "dist");
		symlinkSync(real, link);
		expect(() => hashArtifact(link)).toThrow(/symlinked artifact root/);
		const dest = cloneWithKeep(root);
		expect(() => copyVerifiedBundle(link, dest, expected)).toThrow(/symlinked artifact root/);
		untouched(dest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("nonregular artifact entries are rejected before the clone changes", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const dist = resolve(root, "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(resolve(dist, "README.md"), "hello\n");
		const expected = hashArtifact(dist);
		execFileSync("mkfifo", [resolve(dist, "pipe")]);
		expect(() => hashArtifact(dist)).toThrow(/regular files/);
		const dest = cloneWithKeep(root);
		expect(() => copyVerifiedBundle(dist, dest, expected)).toThrow(/regular files/);
		untouched(dest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a regular artifact matches its receipt and replaces the clone", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const dist = resolve(root, "dist");
		mkdirSync(resolve(dist, "skills"), { recursive: true });
		writeFileSync(resolve(dist, "README.md"), "hello\n");
		writeFileSync(resolve(dist, "skills/SKILL.md"), "# Skill\n");
		const expected = hashArtifact(dist);
		const dest = cloneWithKeep(root);
		writeFileSync(resolve(dest, "OLD"), "old\n");
		copyVerifiedBundle(dist, dest, expected);
		expect(readFileSync(resolve(dest, ".git", "HEAD"), "utf8")).toBe("ref\n");
		expect(readFileSync(resolve(dest, "README.md"), "utf8")).toBe("hello\n");
		expect(readFileSync(resolve(dest, "skills/SKILL.md"), "utf8")).toBe("# Skill\n");
		expect(() => readFileSync(resolve(dest, "OLD"))).toThrow();
		expect(() => readFileSync(resolve(dest, "KEEP"))).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a backslash filename cannot stand in for a nested skill path", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const dist = resolve(root, "dist");
		const skill = resolve(dist, "skills/rolebook-setup/SKILL.md");
		mkdirSync(resolve(dist, "skills/rolebook-setup"), { recursive: true });
		const original = "# Original\n";
		writeFileSync(skill, original);
		const expected = hashArtifact(dist);
		const changed = "# Changed\n";
		writeFileSync(skill, changed);
		const alias = "skills\\rolebook-setup\\SKILL.md";
		writeFileSync(resolve(dist, alias), original);
		const actual = hashArtifact(dist);
		expect(actual["skills/rolebook-setup/SKILL.md"]).toBe(sha256(changed));
		expect(actual[alias]).toBe(sha256(original));
		const dest = cloneWithKeep(root);
		expect(() => copyVerifiedBundle(dist, dest, expected)).toThrow(/do not match the receipt/);
		untouched(dest);
		expect(() => readFileSync(resolve(dest, "skills/rolebook-setup/SKILL.md"))).toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a root __proto__ file is bound by the receipt and cannot be copied unlisted", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const dist = resolve(root, "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(resolve(dist, "README.md"), "hello\n");
		const withoutProto = hashArtifact(dist);
		writeFileSync(resolve(dist, "__proto__"), "unlisted\n");
		const hidden = cloneWithKeep(root);
		expect(() => copyVerifiedBundle(dist, hidden, withoutProto)).toThrow(
			/do not match the receipt/,
		);
		untouched(hidden);
		expect(() => readFileSync(resolve(hidden, "__proto__"))).toThrow();

		const bound = "bound\n";
		writeFileSync(resolve(dist, "__proto__"), bound);
		const expected = hashArtifact(dist);
		expect(Object.hasOwn(expected, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(expected, "__proto__")?.value).toBe(sha256(bound));
		writeFileSync(resolve(dist, "__proto__"), "tampered\n");
		const dest = cloneWithKeep(root);
		expect(() => copyVerifiedBundle(dist, dest, expected)).toThrow(
			/hash does not match the receipt/,
		);
		untouched(dest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("copyVerifiedBundle refuses to overwrite a monorepo-shaped directory", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-receipt-"));
	try {
		const dist = resolve(root, "dist");
		mkdirSync(dist, { recursive: true });
		writeFileSync(resolve(dist, "README.md"), "hello\n");
		const expected = hashArtifact(dist);
		const dest = cloneWithKeep(root);
		mkdirSync(resolve(dest, "packages"), { recursive: true });
		expect(() => copyVerifiedBundle(dist, dest, expected)).toThrow(/Rolebook monorepo/);
		untouched(dest);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("assertSafeSkillsClone rejects wrong remotes and dirty worktrees, accepts clean skills mirror", () => {
	const root = mkdtempSync(resolve(tmpdir(), "rolebook-skills-clone-"));
	try {
		const clone = resolve(root, "skills-mirror");
		mkdirSync(clone, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: clone });
		execFileSync(
			"git",
			["remote", "add", "origin", "https://github.com/rolebook-authz/rolebook.git"],
			{
				cwd: clone,
			},
		);
		expect(() => assertSafeSkillsClone(clone)).toThrow(
			/does not match rolebook-authz\/rolebook-skills/,
		);

		execFileSync(
			"git",
			["remote", "set-url", "origin", "https://github.com/rolebook-authz/rolebook-skills.git"],
			{ cwd: clone },
		);
		writeFileSync(resolve(clone, "UNTRACKED"), "keep\n");
		expect(() => assertSafeSkillsClone(clone)).toThrow(/uncommitted or untracked/);

		rmSync(resolve(clone, "UNTRACKED"));
		expect(() => assertSafeSkillsClone(clone)).not.toThrow();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the mirror guard preserves ignored and hidden untracked destination files", () => {
	const clone = mkdtempSync(resolve(tmpdir(), "rolebook-skills-clone-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: clone });
	try {
		git("init", "-q");
		git("remote", "add", "origin", "https://github.com/rolebook-authz/rolebook-skills.git");
		git("config", "status.showUntrackedFiles", "no");
		writeFileSync(resolve(clone, ".gitignore"), ".env\ncache/\n");
		git("add", "-f", ".gitignore");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"commit",
			"--no-gpg-sign",
			"-qm",
			"Ignore local files",
		);
		mkdirSync(resolve(clone, ".git/info"), { recursive: true });
		writeFileSync(resolve(clone, ".git/info/exclude"), "local-only\n");
		expect(() => assertSafeSkillsClone(clone)).not.toThrow();
		for (const name of ["local-only", ".env", ".untracked", "cache/nested"]) {
			if (name.startsWith("cache/")) mkdirSync(resolve(clone, "cache"));
			const file = resolve(clone, name);
			writeFileSync(file, "keep\n");
			expect(() => assertSafeSkillsClone(clone)).toThrow(/destination clone/);
			expect(readFileSync(file, "utf8")).toBe("keep\n");
			rmSync(file);
		}
	} finally {
		rmSync(clone, { recursive: true, force: true });
	}
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
	test(`the mirror guard preserves edits hidden by ${flag}`, () => {
		const clone = mkdtempSync(resolve(tmpdir(), "rolebook-skills-clone-"));
		const git = (...args: string[]) => execFileSync("git", args, { cwd: clone, encoding: "utf8" });
		try {
			git("init", "-q");
			git("remote", "add", "origin", "https://github.com/rolebook-authz/rolebook-skills.git");
			const file = resolve(clone, "README.md");
			writeFileSync(file, "original\n");
			git("add", "README.md");
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"--no-gpg-sign",
				"-qm",
				"Add readme",
			);
			git("update-index", flag, "README.md");
			writeFileSync(file, "local edits\n");
			expect(git("status", "--porcelain")).toBe("");
			expect(() => assertSafeSkillsClone(clone)).toThrow(/index flags/);
			expect(readFileSync(file, "utf8")).toBe("local edits\n");
		} finally {
			rmSync(clone, { recursive: true, force: true });
		}
	});
}
