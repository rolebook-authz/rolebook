import { booleanFlag, noPositionals, parseArgs, stringFlag } from "../args.js";
import { type CliIo, EXIT } from "../io.js";
import { emit } from "../output.js";
import { loadPolicy } from "../policy-file.js";
import {
	buildWhatIf,
	guardrailSources,
	offlineSources,
	readJsonFile,
	whatIfLines,
} from "../what-if.js";

export const WHAT_IF_HELP = `Usage: rolebook what-if --baseline <policy> --candidate <policy> --checks <file> [options]
       rolebook what-if --impact <file> [options]

Reports what changing a policy would do, before you ship it: which sample checks the candidate
decides differently from the baseline, what your server's impact preview found, optionally what a
guardrail policy would have done to recorded decisions, and how the candidate compares with a
legacy system's decisions. Nothing is sent anywhere and nothing is written.

Options:
  --baseline <policy>     The policy in force: a .json file or a module, as for policy diff
  --candidate <policy>    The policy you would ship
  --checks <file>         Sample checks: {"checks": [{"name"?, "request": <authorization request>}]}
                          A check either policy refuses as malformed (INVALID_REQUEST, UNKNOWN_ROLE
                          and the like) is an error, never "no impact"
  --impact <file>         A saved result of your server's policies.previewImpact (.json)
  --guardrail <file>      A guardrail policy (.json) to replay over recorded decisions
  --decisions <file>      Recorded decisions: {"tenantId", "records": [<decision record>]}
  --since <time>          Start of the replayed window, inclusive (a date or an RFC 3339 time)
  --until <time>          End of the replayed window, exclusive
  --shadow <file>         Shadow samples compared with the candidate:
                          {"runId", "maxSamples"?, "samples": [{"request", "legacy", "comparability"}],
                           "falseDenyBudget"?, "dispositions"?, "explainedFalseAllows"?}
  --export <name>         The module export to read. Default: policy, then the default export
  --json                  Print the report as JSON

--baseline, --candidate and --checks go together, and so do --guardrail, --decisions, --since and
--until. Give the checks, --impact, or both; --shadow needs the checks. The guardrail simulation needs
@rolebook/guardrails and the shadow comparison needs @rolebook/migrate, installed in your project.
A policy module runs in a child process that is not given your credentials; it is not a sandbox, so
use only your own files.

Exit status: 0 no impact, 1 impact found (a changed check, a changed, unevaluable or lost custom
role in the impact preview, a guardrail match, a shadow mismatch, or a cutover that is not ready),
2 error.`;

export async function runWhatIf(argv: readonly string[], io: CliIo): Promise<number> {
	const args = parseArgs(argv, {
		baseline: "string",
		candidate: "string",
		checks: "string",
		guardrail: "string",
		decisions: "string",
		since: "string",
		until: "string",
		shadow: "string",
		impact: "string",
		export: "string",
		json: "boolean",
	});
	noPositionals(args);
	const offline = offlineSources(
		{
			baseline: stringFlag(args, "baseline"),
			candidate: stringFlag(args, "candidate"),
			checks: stringFlag(args, "checks"),
		},
		(name) => `--${name}`,
	);
	const impact = stringFlag(args, "impact");
	const guardrail = guardrailSources(
		{
			guardrail: stringFlag(args, "guardrail"),
			decisions: stringFlag(args, "decisions"),
			since: stringFlag(args, "since"),
			until: stringFlag(args, "until"),
		},
		(name) => `--${name}`,
	);
	const shadow = stringFlag(args, "shadow");
	const exportName = stringFlag(args, "export");
	const report = await buildWhatIf(
		{
			...(offline === undefined ? {} : { offline }),
			...(impact === undefined ? {} : { impact }),
			...(guardrail === undefined ? {} : { guardrail }),
			...(shadow === undefined ? {} : { shadow }),
		},
		{
			policy: (path) => loadPolicy(path, io.cwd, exportName),
			json: (path) => readJsonFile(path, io.cwd),
		},
	);
	emit(io, booleanFlag(args, "json"), report, () => whatIfLines(report));
	return report.impact ? EXIT.negative : EXIT.ok;
}
