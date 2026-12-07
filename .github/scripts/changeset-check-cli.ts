import { join } from "node:path";
import { checkChangesets, parseChangesetCheckArgs } from "./changeset-check.ts";

const repoRoot = join(import.meta.dir, "../..");
const { baseSha } = parseChangesetCheckArgs(process.argv.slice(2));
const result = await checkChangesets({ repoRoot, baseSha });
console.log(JSON.stringify(result, null, 2));
