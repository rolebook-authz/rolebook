import { booleanFlag, noPositionals, parseArgs, stringFlag } from "../args.js";
import { ENV, resolveServerConfig } from "../config.js";
import { type CliIo, EXIT } from "../io.js";
import { type McpStreams, serveMcp } from "../mcp/server.js";

export const MCP_HELP = `Usage: rolebook mcp [--url <url>] [--read-only]

Use --read-only to expose only inspection tools.

Runs a Model Context Protocol server on stdin and stdout, next to your own Rolebook server. Your
agent's MCP client starts it. It acts as the identity in its configuration:

  ROLEBOOK_URL         The mounted Sharing API, for example https://app.example.com/api/sharing
  ROLEBOOK_TOKEN       Sent as Authorization: Bearer <token>
  ROLEBOOK_COOKIE      Sent as the Cookie header
  ROLEBOOK_HEADERS     A JSON object of further headers your server needs
  ROLEBOOK_POLICY      Optional: a local policy file for get_policy and list_roles

At least one of ROLEBOOK_TOKEN, ROLEBOOK_COOKIE and ROLEBOOK_HEADERS is required. Your server's
getContext turns them into the tenant and the actor; no tool argument can name either. Changes are
previewed first and applied only through apply_change with the preview's confirmation.`;

export async function runMcp(
	argv: readonly string[],
	io: CliIo,
	streams: McpStreams,
): Promise<number> {
	const args = parseArgs(argv, { url: "string", "read-only": "boolean" });
	noPositionals(args);
	// Fail closed before reading a single message: no URL or no identity, no server.
	const config = resolveServerConfig(io.env, stringFlag(args, "url"));
	const policyPath = io.env[ENV.policy];
	await serveMcp(
		{
			config,
			readOnly: booleanFlag(args, "read-only"),
			cwd: io.cwd,
			...(policyPath === undefined || policyPath.length === 0 ? {} : { policyPath }),
			...(io.fetch === undefined ? {} : { fetch: io.fetch }),
		},
		streams,
	);
	return EXIT.ok;
}
