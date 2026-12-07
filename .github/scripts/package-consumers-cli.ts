import { selectionMode, verifyPackageConsumers } from "./package-consumers.ts";

function optionalResult(resultPath: string | undefined): { resultPath?: string } {
	return resultPath === undefined ? {} : { resultPath };
}

const parsed = selectionMode(process.argv.slice(2));
const result = await verifyPackageConsumers({
	root: process.cwd(),
	mode: parsed.mode,
	keep: parsed.keep,
	...optionalResult(parsed.resultPath),
});
if (!result.ok) {
	console.error(result.failures.join("\n"));
	process.exit(1);
}
if (result.skipped) {
	console.log("package consumers: skipped, no publishable package was selected.");
}
