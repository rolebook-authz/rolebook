import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** For tests: a repository with `files` on `main`, and the merges a merge queue makes in it. */
export function queueRepository(t, files) {
	const cwd = mkdtempSync(join(tmpdir(), "rolebook-queue-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", args, { cwd }).toString().trim();
	const commit = (changes) => {
		for (const [path, content] of Object.entries(changes)) {
			mkdirSync(dirname(join(cwd, path)), { recursive: true });
			if (content === null) rmSync(join(cwd, path));
			else writeFileSync(join(cwd, path), content);
		}
		git("add", "-A");
		git("commit", "-qm", "change");
		return git("rev-parse", "HEAD");
	};
	git("init", "-q", "-b", "main");
	git("config", "user.name", "CI test");
	git("config", "user.email", "ci@example.invalid");
	git("config", "commit.gpgsign", "false");
	return {
		cwd,
		git,
		main: commit(files),
		/** The head of a pull request that branched from `from`. A null content deletes the file. */
		branch: (from, changes) => {
			git("checkout", "-q", "--detach", from);
			return commit(changes);
		},
		/** The commit the queue makes for `head` behind `base`. It stays checked out. */
		merge: (base, head) => {
			git("checkout", "-q", "--detach", base);
			git("merge", "-q", "--no-ff", "-m", "group", head);
			return git("rev-parse", "HEAD");
		},
	};
}

/** The part of the event payload that CI reads on a merge group. */
export const groupEvent = (head_sha, base_sha, base_ref = "refs/heads/main") => ({
	merge_group: {
		head_sha,
		base_sha,
		base_ref,
		head_ref: "refs/heads/gh-readonly-queue/main/pr-1",
	},
});
