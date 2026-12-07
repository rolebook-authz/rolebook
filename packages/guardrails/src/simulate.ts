import type { ResourceRef } from "@rolebook/core";
import type { ApprovalRequest } from "./approvals.js";
import { medianApprovalWaitSeconds } from "./approvals.js";
import type { DecisionRecord } from "./decision-log.js";
import { defineGuardrailPolicy } from "./define.js";
import { applyPolicy, compilePolicy } from "./evaluate.js";
import type { GuardrailMatchEffect, GuardrailPolicy } from "./types.js";

export interface ImpactSample {
	readonly recordId: string;
	readonly at: string;
	readonly subject: ResourceRef;
	readonly permission: string;
	readonly resource: ResourceRef;
	readonly effect: GuardrailMatchEffect;
	readonly uncertain: boolean;
}

export interface GuardrailImpact {
	readonly policyId: string;
	/** Records read from the window. */
	readonly scanned: number;
	/** Of those, the checks core Rolebook allowed: the only ones a guardrail can change. */
	readonly considered: number;
	/** Checks the policy applies to, including those an exception lets through. */
	readonly matched: number;
	readonly byEffect: Readonly<Record<GuardrailMatchEffect, number>>;
	/** Matches that apply only because a fact the policy reads was missing. */
	readonly uncertain: number;
	readonly distinctSubjects: number;
	/** `matched` divided by the window's length in days; 0 for an empty or inverted window. */
	readonly matchesPerDay: number;
	/** Median wait of past approvals under this policy, when history was supplied. */
	readonly medianApprovalWaitSeconds?: number;
	readonly samples: readonly ImpactSample[];
	/** True when the window held more records than were read. */
	readonly truncated: boolean;
}

export interface SimulateOptions {
	readonly since: Date;
	readonly until: Date;
	readonly sampleLimit?: number;
	/** Set when the reader stopped at a limit, so the report says the counts are a lower bound. */
	readonly truncated?: boolean;
	/** Past approval requests, to estimate the wait an approval policy adds. */
	readonly history?: readonly ApprovalRequest[];
}

/**
 * Replay recorded checks against one policy as if it were enforced, whatever its status. Nothing
 * is written and no decision changes.
 */
export function simulateGuardrail(
	value: GuardrailPolicy | unknown,
	records: readonly DecisionRecord[],
	options: SimulateOptions,
): GuardrailImpact {
	const policy = defineGuardrailPolicy(value);
	const compiled = compilePolicy(policy);
	const sampleLimit = options.sampleLimit ?? 10;
	const byEffect: Record<GuardrailMatchEffect, number> = {
		block: 0,
		requireApproval: 0,
		notify: 0,
		exception: 0,
	};
	const subjects = new Set<string>();
	const samples: ImpactSample[] = [];
	let considered = 0;
	let matched = 0;
	let uncertain = 0;
	for (const record of records) {
		if (!record.coreAllowed) continue;
		considered += 1;
		const application = applyPolicy(compiled, {
			...record,
			...(record.dropped === undefined ? {} : { unavailable: record.dropped }),
		});
		if (!application.applies) continue;
		matched += 1;
		if (application.uncertain) uncertain += 1;
		const effect: GuardrailMatchEffect = application.exception ? "exception" : policy.effect.type;
		byEffect[effect] += 1;
		subjects.add(`${record.subject.type}:${record.subject.id}`);
		// Newest first, like an activity feed.
		samples.unshift(
			Object.freeze({
				recordId: record.id,
				at: record.at,
				subject: Object.freeze({ type: record.subject.type, id: record.subject.id }),
				permission: record.permission,
				resource: record.resource.ref,
				effect,
				uncertain: application.uncertain,
			}),
		);
		if (samples.length > sampleLimit) samples.pop();
	}
	const days = (options.until.getTime() - options.since.getTime()) / 86_400_000;
	const wait =
		policy.effect.type === "requireApproval" && options.history
			? medianApprovalWaitSeconds(options.history.filter((row) => row.policyId === policy.id))
			: undefined;
	return Object.freeze({
		policyId: policy.id,
		scanned: records.length,
		considered,
		matched,
		byEffect: Object.freeze(byEffect),
		uncertain,
		distinctSubjects: subjects.size,
		// The actual window: one match in a one-minute window is 1,440 a day. An empty window has no rate.
		matchesPerDay: days > 0 ? Math.round((matched / days) * 10) / 10 : 0,
		...(wait === undefined ? {} : { medianApprovalWaitSeconds: wait }),
		samples: Object.freeze(samples),
		truncated: options.truncated ?? false,
	});
}
