/** Network stage. Installs and verifies one consumer with trusted tools, and runs none of its code. */
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { TrustedRoot } from "@sigstore/protobuf-specs";
import { assertNpm, INSTALL_FLAGS, installFailure, NPM_FLAGS, npm, REGISTRY } from "./npm.ts";
import {
	createStatementVerifier,
	readAudit,
	type SigstoreLibraries,
	verifyProvenance,
} from "./provenance.ts";
import {
	type ReadManifest,
	readRegistryKeys,
	readSignedPackages,
	REGISTRY_KEYS_TARGET,
	type RegistryKey,
} from "./signatures.ts";
import { assertNode, CheckError, readRequest, runTask } from "./task.ts";
import { planTree, readTree, requireLocations, type TreeBuilder } from "./tree.ts";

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

	// npm's own copies of Arborist, pacote and the Sigstore libraries, covered by the integrity of
	// its tarball.
	const require = createRequire("/tool/package.json");
	const libraries = {
		...require("@sigstore/core"),
		...require("@sigstore/bundle"),
		...require("@sigstore/verify"),
	} as SigstoreLibraries;
	const { manifest } = require("pacote") as { manifest: ReadManifest };
	const Arborist = require("@npmcli/arborist") as TreeBuilder;
	const { getTrustedRoot, initTUF } = require("@sigstore/tuf") as {
		getTrustedRoot(options: { cachePath: string; forceCache: boolean }): Promise<TrustedRoot>;
		initTUF(options: { cachePath: string }): Promise<{ getTarget(name: string): Promise<string> }>;
	};
	// Read before the audit, which reports some trust data faults without a code.
	const cachePath = "/work/cache/_tuf";
	let keys: RegistryKey[];
	let trustedRoot: TrustedRoot;
	try {
		const tuf = await initTUF({ cachePath });
		keys = readRegistryKeys(await tuf.getTarget(REGISTRY_KEYS_TARGET));
		trustedRoot = await getTrustedRoot({ cachePath, forceCache: true });
	} catch {
		throw new CheckError("TRUST_ROOT_UNAVAILABLE");
	}

	// No `--workspaces=false` here. With it, npm 11.17.0 leaves out the edges of the root project,
	// so it silently skips every package that only the root depends on.
	const audit = readAudit(
		await npm(
			["audit", "signatures", "--include-attestations", ...NPM_FLAGS, ...state],
			project,
			request.timeouts.install,
		),
	);
	const lock = JSON.parse(readFileSync(`${project}/package-lock.json`, "utf8"));
	// First, because it needs no network that could fail and hide its result.
	const packages = verifyProvenance(
		request.targets,
		audit,
		lock,
		createStatementVerifier(libraries, trustedRoot),
	);
	const signed = await readSignedPackages(lock.packages, keys, manifest, {
		cache: "/work/cache/_cacache",
		timeoutMs: request.timeouts.install,
	});
	// npm reports success, and still locks the package, when it could not unpack an optional one.
	const planned = await planTree(project, lock.packages, Arborist, {
		cache: "/work/cache/_cacache",
		npm: request.npm,
		registry: REGISTRY,
	});
	const installed = readTree(project, lock.packages);
	requireLocations(installed, planned, "INSTALL_INCOMPLETE");
	return { signed, packages, installed };
});
