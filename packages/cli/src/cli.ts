import { ACCESS_HELP, runAccess } from "./commands/access.js";
import { CASBIN_HELP } from "./commands/casbin.js";
import { DOCTOR_HELP, runDoctor } from "./commands/doctor.js";
import { EXPLAIN_HELP, runExplain } from "./commands/explain.js";
import { INIT_HELP, runInit } from "./commands/init.js";
import { MCP_HELP, runMcp } from "./commands/mcp.js";
import { POLICY_HELP, runPolicy } from "./commands/policy.js";
import {
	SCHEMA_HELP,
	runSchema,
	MIGRATE_HELP,
	MIGRATE_PLAN_HELP,
	SHARING_HELP,
	runMigrate,
	runSharing,
} from "./commands/sharing-storage.js";
import { runTest, TEST_HELP } from "./commands/test.js";
import { runWhatIf, WHAT_IF_HELP } from "./commands/what-if.js";
import { CliError, type CliIo, EXIT } from "./io.js";
import type { McpStreams } from "./mcp/server.js";
import { safeText } from "./safe.js";
import { VERSION } from "./version.js";

export const HELP = `rolebook ${VERSION}

Usage: rolebook <command> [options]

Commands:
  init            Plan and set up Rolebook in your project: Core only, or with resource sharing
  doctor          Check your Rolebook setup
  explain         Ask your Rolebook server why someone can or cannot do something
  access          Read and change access through your Rolebook server
  schema          Print ORM coexistence configuration and migration SQL
  migrate plan    Print sharing migration SQL
  migrate casbin  Check a Casbin model and policy before you plan a migration
  sharing add     Scaffold a sharing resource and contract tests
  policy diff     Compare two policies, for example staging and production
  test            Run authorization test cases and the role matrix against a policy
  what-if         Report what a policy change would do: checks, guardrails, shadow comparison
  mcp             Run the MCP server for your agent, next to your Rolebook server

Run rolebook <command> --help for a command's options. Before it is installed in a project, run
it as npx @rolebook/cli <command>, for example npx @rolebook/cli init. Never npx rolebook: the
unscoped npm package named rolebook is unrelated.

The server commands (explain, access, mcp) talk only to the server in ROLEBOOK_URL, with the
credentials in ROLEBOOK_TOKEN, ROLEBOOK_COOKIE or ROLEBOOK_HEADERS. Nothing else is contacted, and
nothing is sent anywhere else.`;

const COMMANDS: Readonly<Record<string, { readonly help: string }>> = {
	schema: { help: SCHEMA_HELP },
	migrate: { help: MIGRATE_HELP },
	sharing: { help: SHARING_HELP },
	init: { help: INIT_HELP },
	doctor: { help: DOCTOR_HELP },
	explain: { help: EXPLAIN_HELP },
	access: { help: ACCESS_HELP },
	policy: { help: POLICY_HELP },
	test: { help: TEST_HELP },
	"what-if": { help: WHAT_IF_HELP },
	mcp: { help: MCP_HELP },
};

/** The subcommands with their own help: `rolebook migrate casbin --help`. */
const MIGRATE_TOPICS: ReadonlyMap<string, string> = new Map([
	["plan", MIGRATE_PLAN_HELP],
	["casbin", CASBIN_HELP],
]);

const HELP_FLAGS = new Set(["--help", "-h"]);

/**
 * Help is asked for only in command position: `rolebook access --help` or
 * `rolebook access check --help`. A flag value that happens to read "--help" is not a request for
 * help, so `--action --help` cannot print help and exit 0 as if a check had passed.
 */
function isHelp(rest: readonly string[]): boolean {
	const [first, second] = rest;
	if (first !== undefined && HELP_FLAGS.has(first)) return rest.length === 1;
	return (
		rest.length === 2 &&
		first !== undefined &&
		!first.startsWith("-") &&
		second !== undefined &&
		HELP_FLAGS.has(second)
	);
}

/**
 * `schema` takes help only as `schema --help`; `test` only as `test --help` or
 * `test matrix --help`, so `test suite.json --help` is a usage error, never a pass.
 */
function helpApplies(command: string, rest: readonly string[]): boolean {
	if (command === "schema") return rest.length === 1;
	if (command === "test") return rest.length === 1 || rest[0] === "matrix";
	return true;
}

/** Runs one invocation and returns its exit status. It never calls process.exit. */
export async function runCli(
	argv: readonly string[],
	io: CliIo,
	streams?: McpStreams,
): Promise<number> {
	const [command, ...rest] = argv;
	try {
		if (command === undefined || command === "--help" || command === "-h" || command === "help") {
			io.stdout(`${HELP}\n`);
			return command === undefined ? EXIT.error : EXIT.ok;
		}
		if (command === "--version" || command === "-v") {
			io.stdout(`${VERSION}\n`);
			return EXIT.ok;
		}
		const entry = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
		if (entry === undefined)
			throw new CliError("USAGE", `Unknown command ${command}. Run rolebook --help`);
		if (isHelp(rest) && helpApplies(command, rest)) {
			const topic = command === "migrate" ? MIGRATE_TOPICS.get(rest[0] as string) : undefined;
			io.stdout(`${topic ?? entry.help}\n`);
			return EXIT.ok;
		}
		switch (command) {
			case "schema":
				return await runSchema(rest, io);
			case "migrate":
				return await runMigrate(rest, io);
			case "sharing":
				return await runSharing(rest, io);
			case "init":
				return await runInit(rest, io);
			case "doctor":
				return await runDoctor(rest, io);
			case "explain":
				return await runExplain(rest, io);
			case "access":
				return await runAccess(rest, io);
			case "policy":
				return await runPolicy(rest, io);
			case "test":
				return await runTest(rest, io);
			case "what-if":
				return await runWhatIf(rest, io);
			default: {
				if (streams === undefined)
					throw new CliError("USAGE", "rolebook mcp needs standard input and output");
				return await runMcp(rest, io, streams);
			}
		}
	} catch (error) {
		if (error instanceof CliError) {
			io.stderr(`rolebook: ${safeText(error.message)}\n`);
			if (error.code === "USAGE") io.stderr("Run rolebook --help for usage.\n");
			return error.exitCode;
		}
		io.stderr("rolebook: unexpected internal error\n");
		return EXIT.error;
	}
}
