import type { HttpInspectionResult } from "@rolebook/client";
import { booleanFlag, noPositionals, parseArgs, requiredFlag, stringFlag } from "../args.js";
import { resolveServerConfig } from "../config.js";
import { type CliIo, EXIT } from "../io.js";
import { emit, plain } from "../output.js";
import { formatRef, parseRef } from "../refs.js";
import { call, client } from "../remote.js";
import { checkedExplanation } from "../verify.js";

export const EXPLAIN_HELP = `Usage: rolebook explain --resource <type:id> --action <action> [options]

Asks your Rolebook server why a subject can or cannot do something, now.

Options:
  --resource <type:id>   The item, for example project:q3-report
  --action <action>      The action, for example delete
  --subject <type:id>    Whose access to explain. Default: the configured identity
  --field <name>         Explain one field of the item
  --url <url>            The Sharing API URL. Default: ROLEBOOK_URL
  --json                 Print the server's explanation as JSON

The server must have inspection enabled, and the configured identity must be allowed to inspect.
Exit status: 0 explained, 1 not explained (refused, not found, rate limited), 2 error.`;

const FAILURE_TEXT: Record<string, string> = {
	INVALID_REQUEST: "The server refused the request as invalid",
	NOT_FOUND_OR_DENIED:
		"Inspection may be disabled, the resource or subject may be unavailable, or you may lack permission to inspect the resource.",
	RATE_LIMITED: "The server's inspection rate limit was reached; try again later",
	INSPECTION_UNAVAILABLE: "Inspection is unavailable on the server right now",
};

export function explanationLines(result: HttpInspectionResult): string[] {
	if (!result.ok) return [`${result.code}: ${FAILURE_TEXT[result.code] ?? result.code}`];
	const e = result.explanation;
	const d = e.decision;
	const target = `${formatRef(e.target)} → ${formatRef(e.resource)} ${e.action}${e.field === undefined ? "" : ` (field ${e.field})`}`;
	const lines = [`${d.allowed ? "ALLOWED" : "DENIED"}  ${target}`, `Code: ${d.code}`];
	if (d.matched !== undefined) {
		const via = d.matched.via === undefined ? "" : ` via ${formatRef(d.matched.via)}`;
		lines.push(
			`Decided by: ${d.matched.effect} ${d.matched.permission} from role ${d.matched.role}${via}`,
		);
	}
	if (d.trace.length > 0) {
		lines.push("Rules considered:");
		for (const entry of d.trace) {
			const via = entry.via === undefined ? "" : ` via ${formatRef(entry.via)}`;
			lines.push(
				`  ${entry.outcome === "matched" ? "✓" : "·"} ${entry.effect} ${entry.permission} (${entry.role}${via})`,
			);
		}
		if (d.traceTruncated) lines.push("  … more rules were considered than the server returns");
	}
	lines.push(
		`Policy: ${e.policyVersion === undefined ? "" : `${e.policyVersion}, `}digest ${e.policyDigest.slice(0, 12)}`,
		`Read at sharing revision ${e.sharingRevision}`,
	);
	return lines;
}

export async function runExplain(argv: readonly string[], io: CliIo): Promise<number> {
	const args = parseArgs(argv, {
		resource: "string",
		action: "string",
		subject: "string",
		field: "string",
		url: "string",
		json: "boolean",
	});
	noPositionals(args);
	const resource = parseRef(requiredFlag(args, "resource"), "resource");
	const action = requiredFlag(args, "action");
	const subjectText = stringFlag(args, "subject");
	const field = stringFlag(args, "field");
	const config = resolveServerConfig(io.env, stringFlag(args, "url"));
	const sharing = client(config, io.fetch);
	const request = {
		resource,
		action,
		...(subjectText === undefined ? {} : { subject: parseRef(subjectText, "subject") }),
		...(field === undefined ? {} : { field }),
	};
	const result = checkedExplanation(await call(() => sharing.explain(request)), request);
	emit(io, booleanFlag(args, "json"), plain(result), () => explanationLines(result));
	return result.ok ? EXIT.ok : EXIT.negative;
}
