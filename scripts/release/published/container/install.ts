/** Offline stage. Installs the verified lock again from the read-only cache, without scripts. */
import { cpSync, readFileSync } from "node:fs";
import { assertNpm, INSTALL_FLAGS, installFailure, npm } from "./npm.ts";
import { assertNode, CheckError, readRequest, runTask } from "./task.ts";
import { readTree, requireLocations } from "./tree.ts";

await runTask(async () => {
	const request = readRequest();
	assertNode(request.node);
	await assertNpm(request.npm);
	cpSync("/inputs/consumer", "/consumer", { recursive: true });
	const failure = installFailure(
		await npm(
			["ci", "--offline", ...INSTALL_FLAGS, "--cache=/cache", "--logs-dir=/tmp/logs"],
			"/consumer",
			request.timeouts.install,
		),
	);
	if (failure) throw new CheckError(failure);
	// The read-only lock that the driver checked, not the copy beside the installed packages.
	const { packages } = JSON.parse(readFileSync("/inputs/consumer/package-lock.json", "utf8"));
	const installed = readTree("/consumer", packages);
	requireLocations(installed, request.installed);
	return installed;
});
