import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { coverage } from "../../scripts/release/policy";
import { checkChangesets, gitChangedPaths, parseChangesetCheckArgs } from "./changeset-check.ts";
import { releasePlanSummary } from "./release-plan-summary.ts";

const repoRoot = join(import.meta.dir, "../..");
const { baseSha } = parseChangesetCheckArgs(process.argv.slice(2));
const result = await checkChangesets({
	repoRoot,
	baseSha,
	onPlan(document, packages) {
		const summary = process.env.GITHUB_STEP_SUMMARY;
		if (!summary) return;
		// The summary is advisory: a problem with it must not change the result of the check.
		try {
			appendFileSync(summary, releasePlanSummary(document, packages));
		} catch (error) {
			// One quoted line, so that the message cannot be read as a workflow command.
			console.warn(`The release plan summary was not written: ${JSON.stringify(String(error))}`);
		}
	},
});
coverage(
	gitChangedPaths(repoRoot, baseSha),
	(result.reason === "changeset-present" ? result.changesetFiles : [])
		.map((path) => readFileSync(join(repoRoot, path), "utf8"))
		.join("\n"),
);
console.log(JSON.stringify(result, null, 2));
