/**
 * LOCAL REHEARSAL. Runs the containers of the published SDK check on artifacts built from this
 * checkout, before a release exists. It says nothing about a published release, and
 * `verify:published` cannot reach it. See docs/MAINTAINING.md#rehearse-the-sdk-check.
 *
 *     bun tests/published-consumers/rehearse-sdks.ts <directory with the five release assets>
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { CheckError } from "../../scripts/release/published/container/task";
import { assetNames, releaseTags } from "../../scripts/release/published/github";
import { currentHost } from "../../scripts/release/published/host";
import { type Context, phase } from "../../scripts/release/published/npm";
import { type Host, runChecks, type RunReport } from "../../scripts/release/published/run";
import {
	emptyEvidence,
	type Origins,
	pullRuntimes,
	readSdkSources,
	type SdkEvidence,
	verifyAssets,
	verifyClients,
} from "../../scripts/release/published/sdks";

const REMOTE = "https://github.com/rolebook-authz/rolebook";

export type RehearsalReport = RunReport & {
	kind: "local-rehearsal";
	publishedRelease: false;
	sdk?: SdkEvidence;
};

/**
 * A Git repository with the release tags on one commit. It holds this checkout's Go module and the
 * Rust source from the packaged crate, so Go and Cargo read what a release would give them.
 */
export async function createFixture(
	context: Pick<Context, "execute" | "network" | "scratch">,
	root: string,
	version: string,
	crate: string,
): Promise<{ repository: string; commit: string }> {
	const source = join(context.scratch, "fixture");
	mkdirSync(source);
	const command = async (name: string, ...args: string[]) => {
		const result = await context.execute(name, args, {
			cwd: source,
			env: {
				PATH: process.env.PATH ?? "",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
				GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
			},
			timeoutMs: 60_000,
			maxOutputBytes: 1024 * 1024,
			signal: context.network.signal,
		});
		if (result.status !== 0) throw new CheckError("INTERNAL_ERROR", name);
		return result.stdout.trim();
	};
	const archive = join(context.scratch, "go-module.tar");
	await command("git", "-C", root, "archive", `--output=${archive}`, "HEAD", "sdks/go");
	await command("tar", "-xf", archive);
	await command("tar", "-xzf", crate);
	renameSync(join(source, `rolebook-${version}`), join(source, "sdks/rust"));
	const identity = ["-c", "user.name=Rehearsal", "-c", "user.email=rehearsal@example.invalid"];
	await command("git", "init", "--quiet");
	await command("git", "add", "--all", "--force");
	await command("git", ...identity, "commit", "--quiet", "--message=Local rehearsal");
	for (const tag of releaseTags(version)) await command("git", "tag", tag);
	return { repository: join(source, ".git"), commit: await command("git", "rev-parse", "HEAD") };
}

/** Sends Go and Cargo to the fixture instead of GitHub. crates.io stays the only network source. */
export function rehearsalOrigins(fixture: { repository: string; commit: string }): Origins {
	return {
		commit: fixture.commit,
		mounts: [{ source: fixture.repository, target: "/fixture" }],
		files: {
			gitconfig: `[url "file:///fixture"]\n\tinsteadOf = ${REMOTE}.git\n\tinsteadOf = ${REMOTE}\n[safe]\n\tdirectory = *\n`,
		},
		git: { GIT_CONFIG_GLOBAL: "/inputs/gitconfig", GIT_ALLOW_PROTOCOL: "file:https" },
		cargo: { CARGO_NET_GIT_FETCH_WITH_CLI: "true" },
		// The public checksum database cannot know an unreleased module.
		go: { settings: { GOSUMDB: "off" }, database: false },
	};
}

export async function rehearse(directory: string, host: Host): Promise<RehearsalReport> {
	const report: RehearsalReport = {
		kind: "local-rehearsal",
		publishedRelease: false,
		exitCode: 0,
		failures: [],
		phases: [],
	};
	await runChecks(host, report, 6 * 1024 ** 3, readSdkSources, async (context, sources) => {
		const { version, commit } = JSON.parse(readFileSync(join(directory, "release.json"), "utf8"));
		// The Go module comes from the checkout, so the other artifacts must too.
		if (commit !== report.sourceCommit) throw new CheckError("SDK_ASSET_MISMATCH", "release.json");
		const evidence = emptyEvidence(version);
		report.sdk = evidence;
		const assets = join(context.scratch, "sdk-assets");
		mkdirSync(assets);
		for (const name of readdirSync(directory)) {
			copyFileSync(join(directory, name), join(assets, name));
			const bytes = readFileSync(join(assets, name));
			evidence.assets[name] = createHash("sha256").update(bytes).digest("hex");
		}
		await pullRuntimes(context);
		await verifyAssets(context, sources, { version, commit }, assets);
		const fixture = await phase(context.phases, "rehearsal: create fixture", () =>
			createFixture(context, host.root, version, join(assets, assetNames(version).crate)),
		);
		const outcome = await verifyClients(
			context,
			sources,
			{ version, commit },
			assets,
			evidence,
			rehearsalOrigins(fixture),
		);
		report.failures.push(...outcome.failures);
		report.exitCode = outcome.exitCode;
	});
	return report;
}

if (import.meta.main) {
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
}
