import { execFileSync } from "node:child_process";
import { appendFileSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { approvalSummary } from "../../scripts/release/policy";
import { authorChangeset, loadReleasePlan, prepareRelease } from "./release-plan.ts";

const repoRoot = join(import.meta.dir, "../..");

function flag(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index === -1 ? undefined : argv[index + 1];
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
	if (out === repoRoot) {
		throw new Error("release plan refused: --out must not be the checkout root");
	}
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
