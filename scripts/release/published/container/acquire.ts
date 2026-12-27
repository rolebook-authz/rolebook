/** Network stage. Installs and verifies one consumer with trusted tools, and runs none of its code. */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { TrustedRoot } from "@sigstore/protobuf-specs";
import { assertNpm, INSTALL_FLAGS, installFailure, NPM_FLAGS, npm } from "./npm.ts";
import {
	createStatementVerifier,
	readAudit,
	type SigstoreLibraries,
	verifyProvenance,
} from "./provenance.ts";
import { assertNode, CheckError, readRequest, runTask } from "./task.ts";

const project = "/work/project";
const state = ["--cache=/work/cache", "--logs-dir=/work/logs", "--fetch-retries=2"];

await runTask(async () => {
	const request = readRequest();
	assertNode(request.node);
	await assertNpm(request.npm);
	mkdirSync(project);
	copyFileSync("/inputs/consumer/package.json", `${project}/package.json`);
	const failure = installFailure(
		await npm(["install", ...INSTALL_FLAGS, ...state], project, request.timeouts.install),
	);
	if (failure) throw new CheckError(failure);

	// No `--workspaces=false` here. With it, npm 11.17.0 leaves out the edges of the root project,
	// so it silently skips every package that only the root depends on.
	const audit = readAudit(
		await npm(
			["audit", "signatures", "--include-attestations", ...NPM_FLAGS, ...state],
			project,
			request.timeouts.install,
		),
	);
	// npm's own copies of the Sigstore libraries, covered by the integrity of its tarball.
	const require = createRequire("/tool/package.json");
	const libraries = {
		...require("@sigstore/core"),
		...require("@sigstore/bundle"),
		...require("@sigstore/verify"),
	} as SigstoreLibraries;
	const { getTrustedRoot } = require("@sigstore/tuf") as {
		getTrustedRoot(options: { cachePath: string; forceCache: boolean }): Promise<TrustedRoot>;
	};
	let trustedRoot: TrustedRoot;
	try {
		trustedRoot = await getTrustedRoot({ cachePath: "/work/cache/_tuf", forceCache: true });
	} catch {
		throw new CheckError("TRUST_ROOT_UNAVAILABLE");
	}
	return verifyProvenance(
		request.targets,
		audit,
		JSON.parse(readFileSync(`${project}/package-lock.json`, "utf8")),
		createStatementVerifier(libraries, trustedRoot),
	);
});
