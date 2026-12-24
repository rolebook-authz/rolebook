/**
 * Runs the checks in .github/fixtures/published-connector/ in a throwaway consumer: the PUBLISHED
 * `@rolebook/connector` (the npm `latest`, or the version given as the first argument) and
 * `@rolebook/sharing` installed from npm, beside this checkout's `@rolebook/sharing-sqlite`, packed
 * from its build. The published `@rolebook/sharing-sqlite` is installed too, as
 * `published-sharing-sqlite`, for the control. check.mjs reads how the connector decodes each
 * error; command.mjs sends a real command and reads the receipt it records; sharing.mjs runs the
 * published Sharing's retry classifier and strict delegated check on the build's errors. Both run
 * the libSQL executor too, on @libsql/client 0.17.
 *
 * It uses the names of the releases on npm: `@rolebook/connector` and `@rolebook/connector-protocol` end
 * at 1.1.0. Once `@rolebook/console-connector` and `@rolebook/console-protocol` are published, check those.
 *
 * Usage, from the repository root after `bun run build`:
 *   bun .github/scripts/published-connector.ts [connector-version]
 * Needs the npm registry. Nothing is written outside a temporary directory, which is removed.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function run(command: string, args: string[], cwd: string): string {
	const result = spawnSync(command, args, { cwd, encoding: "utf8" });
	if (result.status !== 0)
		throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
	return result.stdout.trim();
}

const npmVersion = (name: string, range = "latest") =>
	JSON.parse(run("npm", ["view", `${name}@${range}`, "version", "--json"], root)) as
		| string
		| string[];
const exact = (value: string | string[]) => (Array.isArray(value) ? value.at(-1) : value) as string;

const connector = exact(npmVersion("@rolebook/connector", process.argv[2] ?? "latest"));
const directory = mkdtempSync(join(tmpdir(), "rolebook-published-connector-"));
try {
	run("npm", ["pack", "--pack-destination", directory], join(root, "packages/sharing-sqlite"));
	const tarball = readdirSync(directory).find((name) => name.endsWith(".tgz"));
	if (!tarball) throw new Error("npm pack wrote no tarball");
	const consumer = join(directory, "consumer");
	run("mkdir", [consumer], directory);
	writeFileSync(
		join(consumer, "package.json"),
		JSON.stringify({
			name: "published-connector-consumer",
			private: true,
			type: "module",
			dependencies: {
				"@rolebook/connector": connector,
				"@rolebook/connector-protocol": exact(npmVersion("@rolebook/connector-protocol")),
				"@rolebook/core": exact(npmVersion("@rolebook/core")),
				"@rolebook/sharing": exact(npmVersion("@rolebook/sharing")),
				"@rolebook/sharing-sqlite": `file:../${tarball}`,
				"published-sharing-sqlite": `npm:@rolebook/sharing-sqlite@${exact(npmVersion("@rolebook/sharing-sqlite"))}`,
				// The libSQL executor's supported range.
				"@libsql/client": exact(npmVersion("@libsql/client", ">=0.17.0 <0.18.0")),
			},
		}),
	);
	run(
		"npm",
		["install", "--no-audit", "--no-fund", "--ignore-scripts", "--legacy-peer-deps"],
		consumer,
	);
	for (const check of ["check.mjs", "command.mjs", "sharing.mjs"]) {
		copyFileSync(join(root, ".github/fixtures/published-connector", check), join(consumer, check));
		console.log(run("bun", [check], consumer));
	}
} finally {
	rmSync(directory, { recursive: true, force: true });
}
