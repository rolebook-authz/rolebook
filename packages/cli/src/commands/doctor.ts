import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { AccessibleListingError } from "@rolebook/client";
import { booleanFlag, noPositionals, parseArgs, stringFlag } from "../args.js";
import { ENV, resolveServerConfig } from "../config.js";
import { CliError, type CliIo, EXIT } from "../io.js";
import { emit } from "../output.js";
import { loadPolicy } from "../policy-file.js";
import {
	CORE_PACKAGE,
	declaredDependencies,
	installedManifest,
	type Manifest,
	SCOPED_PACKAGES,
	readManifest,
	satisfiesCaret,
	UNRELATED_PACKAGE,
} from "../project.js";
import { client, remoteFailure } from "../remote.js";
import { storageChecks } from "./sharing-storage.js";

export const DOCTOR_HELP = `Usage: rolebook doctor [options]

Checks a Rolebook setup: the Node or Bun version, the installed Rolebook packages and their peers, the
policy file, and, when ROLEBOOK_URL is set, that your Rolebook server answers and accepts the
configured credentials. It changes nothing.

Options:
  --dir <path>      The project directory. Default: the current directory
  --policy <path>   The policy file. A module (.ts, .js) runs in a child process that is not given
                    your credentials; it is not a sandbox, so check only your own files. Default: the first of
                    rolebook.policy.json, src/authz/policy.json and lib/authz/policy.json
  --url <url>       The Sharing API URL. Default: ROLEBOOK_URL
  --db              Inspect persisted storage instead of the server and project
  --config <path>   Storage JSON (default rolebook.storage.json) with dialect and resources.
                    Set filename for sqlite, or expectedSchema and ROLEBOOK_DATABASE_URL for postgres.
                    Install the sharing adapter for the selected dialect. Include policyStoreTablePrefix for versioned storage.
  --tenant <id>     Count unplaced PostgreSQL resources for this tenant
  --json            Print the checks as JSON

Exit status: 0 no check failed, 1 a check failed, 2 error.`;

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
	readonly id: string;
	readonly status: CheckStatus;
	readonly detail: string;
}

/** Data files doctor reads on its own. */
const POLICY_DATA = ["rolebook.policy.json", "src/authz/policy.json", "lib/authz/policy.json"];
/** Modules doctor only points at: running one needs an explicit --policy. */
const POLICY_MODULES = [
	"src/authz/policy.ts",
	"lib/authz/policy.ts",
	"src/authz/policy.js",
	"lib/authz/policy.js",
];

/** An npm package name; anything else (a "../" path, say) is never looked up on disk. */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

/** A listing for a type no policy declares: answered 400 UNKNOWN_RESOURCE_TYPE by a real server. */
const PROBE_TYPE = "rolebook_doctor_probe";

const MARK: Record<CheckStatus, string> = { ok: "✓", warn: "!", fail: "✗", skip: "-" };

/** Rolebook's packages declare Node 24 or later. */
export function nodeCheck(version: string): DoctorCheck {
	if (Number(version.split(".")[0]) >= 24)
		return { id: "node", status: "ok", detail: `Node ${version}` };
	return { id: "node", status: "fail", detail: `Node ${version}; Rolebook needs Node 24 or later` };
}

function optionalPeer(manifest: Manifest, name: string): boolean {
	const meta = manifest.peerDependenciesMeta;
	return (
		typeof meta === "object" &&
		meta !== null &&
		Object.hasOwn(meta, name) &&
		meta[name]?.optional === true
	);
}

async function packageChecks(dir: string): Promise<DoctorCheck[]> {
	const checks: DoctorCheck[] = [];
	const manifest = await readManifest(join(dir, "package.json"));
	if (manifest === undefined) {
		return [{ id: "project", status: "fail", detail: `No readable package.json in ${dir}` }];
	}
	checks.push({
		id: "project",
		status: "ok",
		detail: `package.json ${manifest.name ?? "(unnamed)"}`,
	});
	const direct = declaredDependencies(manifest);
	const peers = manifest.peerDependencies ?? {};
	const declared = new Set([...Object.keys(direct), ...Object.keys(peers)]);
	const family = [...declared].filter(
		(name) => name.startsWith("@rolebook/") && PACKAGE_NAME.test(name),
	);
	if (declared.has(UNRELATED_PACKAGE)) {
		checks.push({
			id: UNRELATED_PACKAGE,
			status: "fail",
			detail: `${UNRELATED_PACKAGE} on npm is an unrelated package, not Rolebook. Remove it and depend on ${CORE_PACKAGE}`,
		});
	}
	if (!family.includes(CORE_PACKAGE)) {
		checks.push({
			id: CORE_PACKAGE,
			status: "fail",
			detail: `${CORE_PACKAGE} is not a dependency of this project`,
		});
	}
	for (const name of family.sort()) {
		const installed = await installedManifest(dir, name);
		if (installed === undefined) {
			if (!Object.hasOwn(direct, name) && optionalPeer(manifest, name)) {
				checks.push({ id: name, status: "skip", detail: "Optional peer is not installed" });
				continue;
			}
			checks.push({
				id: name,
				status: "fail",
				detail: `${name} is declared but not installed. ${SCOPED_PACKAGES}`,
			});
			continue;
		}
		const version = installed.manifest.version ?? "unknown";
		const packageDir = dirname(await realpath(installed.path));
		const problems: string[] = [];
		const unchecked: string[] = [];
		const projectRange = peers[name];
		if (Object.hasOwn(peers, name) && typeof projectRange === "string") {
			const satisfied = satisfiesCaret(version, projectRange);
			if (satisfied === false)
				problems.push(`project needs ${name} ${projectRange}, found ${version}`);
			if (satisfied === undefined) unchecked.push(`${name} ${projectRange}`);
		}
		for (const [peer, range] of Object.entries(installed.manifest.peerDependencies ?? {})) {
			if (!peer.startsWith("@rolebook/")) continue;
			if (!PACKAGE_NAME.test(peer)) continue;
			const peerInstalled = await installedManifest(packageDir, peer);
			if (peerInstalled === undefined) {
				if (optionalPeer(installed.manifest, peer)) continue;
				problems.push(`needs ${peer} ${range}, which is not installed`);
				continue;
			}
			const peerVersion = peerInstalled.manifest.version ?? "unknown";
			const satisfied = satisfiesCaret(peerVersion, range);
			if (satisfied === false) problems.push(`needs ${peer} ${range}, found ${peerVersion}`);
			if (satisfied === undefined) unchecked.push(`${peer} ${range}`);
		}
		if (name === CORE_PACKAGE && satisfiesCaret(version, "^1.0.0") === false) {
			problems.push(`this CLI supports ${CORE_PACKAGE} 1.x`);
		}
		if (problems.length > 0) {
			checks.push({
				id: name,
				status: "fail",
				detail: `${name} ${version}: ${problems.join("; ")}`,
			});
		} else if (unchecked.length > 0) {
			checks.push({
				id: name,
				status: "warn",
				detail: `${name} ${version}: could not check the range of ${unchecked.join(", ")}`,
			});
		} else checks.push({ id: name, status: "ok", detail: `${name} ${version}` });
	}
	return checks;
}

async function policyCheck(dir: string, explicit: string | undefined): Promise<DoctorCheck> {
	const exists = (candidate: string) => existsSync(join(dir, candidate));
	const path = explicit ?? POLICY_DATA.find(exists);
	if (path === undefined) {
		const module = POLICY_MODULES.find(exists);
		if (module !== undefined) {
			return {
				id: "policy",
				status: "warn",
				detail: `${module} is code, so doctor did not run it. To check it, run rolebook doctor --policy ${module}: it then runs in a child process that is not given your credentials. It is not a sandbox: check only your own files`,
			};
		}
		return {
			id: "policy",
			status: "warn",
			detail: `No policy file found (looked for ${[...POLICY_DATA, ...POLICY_MODULES].join(", ")}). Pass --policy, or run rolebook init`,
		};
	}
	try {
		const policy = await loadPolicy(path, dir);
		const roles = Object.keys(policy.roles).length;
		const resources = Object.keys(policy.resources).length;
		return {
			id: "policy",
			status: "ok",
			detail: `${path}: ${resources} resource types, ${roles} roles${policy.version === undefined ? "" : `, version ${policy.version}`}`,
		};
	} catch (error) {
		return {
			id: "policy",
			status: "fail",
			detail: error instanceof CliError ? error.message : `${path} could not be checked`,
		};
	}
}

async function serverCheck(io: CliIo, urlFlag: string | undefined): Promise<DoctorCheck> {
	const url = urlFlag ?? io.env[ENV.url];
	if (url === undefined || url.length === 0) {
		return {
			id: "server",
			status: "skip",
			detail: `${ENV.url} is not set; the server was not checked`,
		};
	}
	let config;
	try {
		config = resolveServerConfig(io.env, urlFlag);
	} catch (error) {
		return { id: "server", status: "fail", detail: (error as CliError).message };
	}
	try {
		await client(config, io.fetch).listAccessible({ type: PROBE_TYPE, action: "read", limit: 1 });
		return {
			id: "server",
			status: "warn",
			detail: `${config.baseUrl} answered, but accepted a listing for the probe type ${PROBE_TYPE}`,
		};
	} catch (error) {
		if (error instanceof AccessibleListingError && error.code === "UNKNOWN_RESOURCE_TYPE") {
			return {
				id: "server",
				status: "ok",
				detail: `${config.baseUrl} answered and accepted the configured credentials`,
			};
		}
		return {
			id: "server",
			status: "fail",
			detail: `${config.baseUrl}: ${remoteFailure(error).message}`,
		};
	}
}

export async function runDoctor(argv: readonly string[], io: CliIo): Promise<number> {
	const args = parseArgs(argv, {
		db: "boolean",
		config: "string",
		tenant: "string",
		dir: "string",
		policy: "string",
		url: "string",
		json: "boolean",
	});
	noPositionals(args);
	const dir = resolve(io.cwd, stringFlag(args, "dir") ?? ".");
	const checks: DoctorCheck[] = booleanFlag(args, "db")
		? await storageChecks(io, dir, stringFlag(args, "config"), stringFlag(args, "tenant"))
		: [
				process.versions.bun
					? { id: "bun", status: "ok", detail: `Bun ${process.versions.bun}` }
					: nodeCheck(process.versions.node),
				...(await packageChecks(dir)),
				await policyCheck(dir, stringFlag(args, "policy")),
				await serverCheck(io, stringFlag(args, "url")),
			];
	const ok = checks.every((check) => check.status !== "fail");
	const warnings = checks.filter((check) => check.status === "warn").length;
	const verdict = !ok
		? "Some checks failed."
		: warnings > 0
			? `No check failed; ${warnings} need${warnings === 1 ? "s" : ""} a look.`
			: "No problems found.";
	emit(io, booleanFlag(args, "json"), { ok, checks }, () => [
		...checks.map((check) => `${MARK[check.status]} ${check.id}: ${check.detail}`),
		verdict,
	]);
	return ok ? EXIT.ok : EXIT.negative;
}
