import { CliError } from "./io.js";

type Core = typeof import("@rolebook/core");

/**
 * The @rolebook/core peer, imported only by the commands that read a policy (`policy diff`, `doctor`
 * with a policy, the MCP policy tools). Every other command, `init`, `--help` and `--version`
 * included, runs in a project that has not installed @rolebook/core yet.
 */
export async function loadCore(
	load: () => Promise<Core> = () => import("@rolebook/core"),
): Promise<Core> {
	try {
		return await load();
	} catch (error) {
		// Bun reports a failed resolution with a ResolveMessage, which is not an Error.
		const fields = (error ?? {}) as { code?: unknown; message?: unknown };
		const text = `${String(fields.code ?? "")} ${String(fields.message ?? "")}`;
		if (
			/ERR_MODULE_NOT_FOUND|Cannot find (?:package|module)/.test(text) &&
			/['"]@rolebook\/core['"/]/.test(text)
		) {
			throw new CliError(
				"MISSING_PEER",
				'This command needs the @rolebook/core package in your project. Rolebook is not on npm yet. Do not install the npm package named "rolebook": it is unrelated.',
			);
		}
		throw new CliError("PEER_FAILED", "The installed @rolebook/core package could not be loaded");
	}
}
