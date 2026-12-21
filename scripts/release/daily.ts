// Bundle this entry point once. The scheduled job never checks out or executes remote code.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { audit, baseline } from "./audit";
import { persist, read } from "./policy";

const dir = dirname(baseline());
const state = join(dir, "audit-status.json");
mkdirSync(dir, { recursive: true, mode: 0o700 });
const previous = existsSync(state) ? read<{ error: string }>(state).error : "";
let error = "";
try {
	await audit();
} catch (cause) {
	error = String(cause).split("\n")[0] ?? "Audit failed";
	console.error(error);
	process.exitCode = 1;
}
persist(state, { at: Date.now(), error });
if (previous !== error) {
	const message = error
		? "Public release check failed. See audit-status.json in the local release state directory."
		: "Public release checks recovered.";
	execFileSync("/usr/bin/osascript", [
		"-e",
		`display notification "${message}" with title "Rolebook"`,
	]);
}
