/**
 * LOCAL REHEARSAL. Runs the containers of the published SDK check on artifacts built from this
 * checkout, before a release exists. It says nothing about a published release, and
 * `verify:published` cannot reach it. See docs/MAINTAINING.md#rehearse-the-sdk-check.
 *
 *     bun tests/published-consumers/rehearse-sdks.ts <directory with the five release assets>
 */
import { join } from "node:path";
import { currentHost } from "../../scripts/release/published/host";
import { rehearse } from "./sdk-rehearsal";

const [directory, ...others] = process.argv.slice(2);
if (!directory || others.length > 0) {
	console.error("Usage: bun tests/published-consumers/rehearse-sdks.ts <assets directory>");
	process.exitCode = 1;
} else {
	console.error("LOCAL REHEARSAL: this does not check a published release.");
	const report = await rehearse(directory, currentHost(join(import.meta.dir, "../..")));
	console.log(JSON.stringify(report, null, 2));
	process.exitCode = report.exitCode;
}
