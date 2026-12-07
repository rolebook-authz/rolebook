import { runRolebookCli } from "../../packages/sharing-testkit/runner/cli.ts";

export * from "../../packages/sharing-testkit/runner/cli.ts";

if (import.meta.main) {
	const result = await runRolebookCli(process.argv.slice(2), {
		stdout: process.stdout,
		stderr: process.stderr,
	});
	process.exit(result.exitCode);
}
