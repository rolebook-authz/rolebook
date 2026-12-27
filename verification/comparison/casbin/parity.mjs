/* global console, process */
import { spawnSync } from "node:child_process";
import { buildDigest, REPO, verifyPins } from "./lib/pins.mjs";

const pins = verifyPins();
// Loaded only now, so no unverified Casbin or judging code decides anything.
const { ledgerCases, matchedCases, scalingCases } = await import("./lib/parity.mjs");

const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REPO, encoding: "utf8" });
const runtime = process.versions.bun
	? `bun ${process.versions.bun}`
	: `node ${process.versions.node}`;
console.log(`${runtime}, casbin ${pins.packages.casbin.version}`);
console.log(
	`Rolebook commit ${commit.status === 0 ? commit.stdout.trim() : "unknown"}, dist ${buildDigest()} (printed, not pinned)`,
);

let total = 0;
let failed = 0;
for (const [name, tally] of [
	["matched", await matchedCases()],
	["scaling", await scalingCases(pins.scaling)],
	["ledger", await ledgerCases()],
]) {
	const checks = Object.values(tally.checks).reduce((sum, count) => sum + count, 0);
	const groups = Object.entries(tally.checks).map(([group, count]) => `${group} ${count}`);
	for (const failure of tally.failures) console.error(`FAIL ${name}/${failure}`);
	console.log(
		`${name}: ${checks} checks, ${tally.failures.length} failures (${groups.join(", ")})`,
	);
	total += checks;
	failed += tally.failures.length;
}
console.log(`total: ${total} checks, ${failed} failures`);
if (total === 0 || failed > 0) process.exitCode = 1;
