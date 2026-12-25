import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { approvalSummary } from "../../scripts/release/policy";
import { authorChangeset, loadReleasePlan, prepareRelease } from "./release-plan.ts";

const repoRoot = join(import.meta.dir, "../..");

function flag(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
}

/** Whether `path` is `folder` or lies inside it. */
function within(folder: string, path: string): boolean {
	const steps = relative(folder, path);
	return steps !== ".." && !steps.startsWith(`..${sep}`) && !isAbsolute(steps);
}

/** What is at `path`, or undefined when nothing is. `follow` looks through a symbolic link. */
function entryAt(path: string, follow = false) {
	try {
		return follow ? statSync(path) : lstatSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return undefined;
		throw error;
	}
}

/** `prepare` empties --out first, so refuse every folder that is not an earlier output. */
function refuseUnsafeOutput(out: string) {
	if (entryAt(out)?.isSymbolicLink()) {
		throw new Error("release plan refused: --out must not be a symbolic link");
	}
	// The closest path that exists decides where a new folder would really be created.
	let existing = out;
	while (!entryAt(existing)) {
		const parent = dirname(existing);
		if (parent === existing) break;
		existing = parent;
	}
	if (!entryAt(existing, true)?.isDirectory()) {
		throw new Error(`release plan refused: ${existing} is not a folder`);
	}
	// The native call also restores the stored letter case of the part that exists.
	const root = realpathSync.native(repoRoot);
	const target = join(realpathSync.native(existing), relative(existing, out));
	if (within(target, root)) {
		throw new Error("release plan refused: --out must not contain the checkout");
	}
	if (target.split(sep).some((part) => part.toLowerCase() === ".git")) {
		throw new Error("release plan refused: --out must not hold Git data");
	}
	if (existing !== out) return;
	const entries = readdirSync(target);
	if (entries.length > 0 && !entries.includes("release-plan.json")) {
		throw new Error(
			`release plan refused: --out ${out} is not empty and holds no release-plan.json; choose another folder or empty it yourself`,
		);
	}
}

const [command, ...argv] = process.argv.slice(2);
if (command === "add") {
	const empty = argv.includes("--empty");
	const initial = argv.includes("--initial");
	const name = flag(argv, "--package");
	const type = flag(argv, "--type") ?? (initial ? "none" : undefined);
	const summary = flag(argv, "--summary") ?? "";
	if (!empty && (!name || !type)) {
		throw new Error(
			"Usage: release-plan.ts add --package <name> --type major|minor|patch|none --summary <text>",
		);
	}
	if (type !== undefined && !["major", "minor", "patch", "none"].includes(type)) {
		throw new Error(`release plan refused: ${type} is not a changeset type`);
	}
	const path = await authorChangeset(repoRoot, {
		empty,
		summary: initial && !summary.startsWith("initial:") ? `initial: ${summary}` : summary,
		releases:
			empty || !name || !type ? [] : [{ name, type: type as "major" | "minor" | "patch" | "none" }],
	});
	console.log(relative(repoRoot, path));
} else if (command === "status") {
	const loaded = await loadReleasePlan(repoRoot);
	rmSync(loaded.staging, { recursive: true, force: true });
	console.log(JSON.stringify(loaded.document, null, 2));
} else if (command === "prepare") {
	const out = resolve(flag(argv, "--out") ?? join(repoRoot, "release-prep"));
	refuseUnsafeOutput(out);
	// Both manual workflows enter here, including when the maintainer's local
	// preflight was skipped. Keep stdout reserved for the JSON release plan.
	execFileSync(process.execPath, ["run", "verify:docs"], {
		cwd: repoRoot,
		stdio: ["ignore", 2, 2],
	});
	rmSync(out, { recursive: true, force: true });
	const plan = await prepareRelease(repoRoot, out);
	if (process.env.GITHUB_STEP_SUMMARY && plan.releases.length)
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, approvalSummary(plan));
	console.log(JSON.stringify(plan, null, 2));
} else {
	throw new Error("Usage: release-plan.ts add|status|prepare");
}
