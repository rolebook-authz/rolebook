/**
 * Installs the recorded npm releases, or one SDK release, into clean consumers and runs their first
 * decisions. See docs/MAINTAINING.md#published-package-check.
 */
import { join } from "node:path";
import { currentHost } from "./published/host";
import { verifyPublished } from "./published/run";

const report = await verifyPublished(
	process.argv.slice(2),
	currentHost(join(import.meta.dir, "../..")),
);
if (report.failures.some(({ reason }) => reason === "INVALID_USAGE"))
	console.error(
		"Usage: bun run verify:published -- --only npm\n" +
			"       bun run verify:published -- --only <sdks|all> --sdk-version <0.x.y>",
	);
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.exitCode;
