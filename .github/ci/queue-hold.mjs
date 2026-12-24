/* global console, process */
import { readFileSync } from "node:fs";
import { withParents } from "./affected.mjs";

// Refuses a merge group while MERGE_QUEUE_HOLD closes `main` for a release promotion. It runs
// whenever it is loaded: a check for the main module could skip it, and a skipped step passes.
const hold = process.env.HOLD ?? "";
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
const { head_sha, base_sha, base_ref } = event.merge_group;
const [head, ...parents] = withParents("HEAD");

// The one value that lets a single commit through: the release record, directly on its base.
const [, base, record] = /^record:([a-f0-9]{40}):([a-f0-9]{40})$/.exec(hold) ?? [];
const isRecord = () =>
	base_ref === "refs/heads/main" &&
	base_sha === base &&
	head === head_sha &&
	parents.join(" ") === `${base} ${record}` &&
	withParents(record).join(" ") === `${record} ${base}`;

const allowed = hold === "open" || (record !== undefined && isRecord());
console.log(
	JSON.stringify({ hold, HEAD: head, parents, head_sha, base_sha, base_ref, allowed }, null, 2),
);
if (!allowed) {
	process.exitCode = 1;
	console.error(
		hold === "all" || record !== undefined
			? "::error::main is on hold for a release promotion. This pull request was not at fault. Do not queue it again until the maintainer reopens the queue."
			: `::error::MERGE_QUEUE_HOLD is ${hold === "" ? "unset" : JSON.stringify(hold)}, so no merge group may land. This pull request was not at fault. The maintainer has to set it to open, all or record:<base>:<head>.`,
	);
}
