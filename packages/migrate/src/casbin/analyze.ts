import { analyzeModel } from "./model.js";
import { analyzePolicy, collectRows } from "./policy.js";
import {
	CASBIN_LIMITS,
	CASBIN_REPORT_NOTE,
	type CasbinCounts,
	type CasbinProfile,
	type CasbinReport,
	Findings,
} from "./report.js";
import { measure, readLines, StepLimit, Steps } from "./text.js";

const NO_COUNTS: CasbinCounts = Object.freeze({
	rows: 0,
	policyRows: 0,
	roleLinks: 0,
	allowRows: 0,
	denyRows: 0,
	users: 0,
	roles: 0,
	domains: 0,
	objects: 0,
	actions: 0,
	maxRoleDepth: 0,
});

interface Analysis {
	readonly findings: Findings;
	readonly profile: CasbinProfile;
	readonly counts: CasbinCounts;
}

/** A refusal before the analysis was complete. It reports only what stopped it, and no totals. */
function stopped(findings: Findings): Analysis {
	return { findings, profile: "unrecognized", counts: NO_COUNTS };
}

function analyzeText(model: string, policy: string): Analysis {
	const steps = new Steps();
	const unreadable = new Findings();
	const modelLines = readLines(model, "model", steps, unreadable);
	const policyLines = readLines(policy, "policy", steps, unreadable);
	if (unreadable.list.length > 0) return stopped(unreadable);

	const rows = collectRows(policyLines);
	const extra = rows[CASBIN_LIMITS.policyRows];
	if (extra !== undefined) {
		const tooMany = new Findings();
		tooMany.add("ROW_LIMIT_EXCEEDED", "policy", extra.line);
		return stopped(tooMany);
	}
	const findings = new Findings();
	const { profile, types } = analyzeModel(modelLines, steps, findings);
	const counts = analyzePolicy(rows, types, steps, findings);
	return { findings, profile, counts };
}

function analyze(model: string, policy: string, oversized: Findings): Analysis {
	if (oversized.list.length > 0) return stopped(oversized);
	try {
		return analyzeText(model, policy);
	} catch (error) {
		if (!(error instanceof StepLimit)) throw error;
		const exhausted = new Findings();
		exhausted.add("WORK_LIMIT_EXCEEDED", "policy");
		return stopped(exhausted);
	}
}

/**
 * Analyzes the text of a Casbin model and its policy CSV, and reports whether they have the
 * domain role shape the Casbin migration guide covers. It reads both only as text: it runs no
 * matcher, decides no request and plans no import. The same input always gives the same report.
 *
 * `recognized` means the two files have that shape. It never authorizes a cutover. Any string is
 * answered with a report, and anything but a string throws `TypeError`.
 */
export function analyzeCasbin(input: {
	readonly model: string;
	readonly policy: string;
}): CasbinReport {
	const { model, policy } = input;
	if (typeof model !== "string" || typeof policy !== "string")
		throw new TypeError("model and policy must be strings");
	const modelSize = measure(model, CASBIN_LIMITS.modelBytes);
	const policySize = measure(policy, CASBIN_LIMITS.policyBytes);
	const oversized = new Findings();
	if (modelSize.tooLarge) oversized.add("MODEL_TOO_LARGE", "model");
	if (policySize.tooLarge) oversized.add("POLICY_TOO_LARGE", "policy");
	const { findings, profile, counts } = analyze(model, policy, oversized);
	return Object.freeze({
		version: 1,
		status: findings.status,
		profile,
		modelDigest: modelSize.digest,
		policyDigest: policySize.digest,
		counts,
		findings: Object.freeze(findings.list),
		truncated: findings.truncated,
		note: CASBIN_REPORT_NOTE,
	});
}
