import { readFileSync } from "node:fs";
import { join } from "node:path";
import { coverage } from "../../scripts/release/policy";
import { checkChangesets, gitChangedPaths, parseChangesetCheckArgs } from "./changeset-check.ts";

const repoRoot = join(import.meta.dir, "../..");
const { baseSha } = parseChangesetCheckArgs(process.argv.slice(2));
const result = await checkChangesets({ repoRoot, baseSha });
coverage(
	gitChangedPaths(repoRoot, baseSha),
	(result.reason === "changeset-present" ? result.changesetFiles : [])
		.map((path) => readFileSync(join(repoRoot, path), "utf8"))
		.join("\n"),
);
console.log(JSON.stringify(result, null, 2));
