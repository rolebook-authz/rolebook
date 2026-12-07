import {
	createAuthorizer,
	type Subject,
	type TrustedResource,
	trustedResource,
} from "@rolebook/core";
import {
	compilePolicy,
	defineFactSchema,
	type Diagnostic,
	type DiagnosticCode,
	validateFacts,
} from "@rolebook/core/authoring";

/**
 * Runnable authoring recipe: declare the facts a policy reads, check the policy against them
 * before it ships, and check request facts before binding. Nothing here changes a decision:
 * Core still decides, and a passing validation is never a grant.
 *
 * Run from a repository checkout: `bun examples/authoring.ts`
 */

export const projectFacts = defineFactSchema({
	format: "rolebook-fact-schema",
	version: 1,
	id: "projects",
	facts: {
		"subject.department": { types: ["string"], required: true },
		"subject.suspended": { types: ["boolean"] },
		"resource.ownerId": { types: ["string"], required: true },
		"resource.status": { types: ["string"] },
		"resource.tags": { types: [{ array: "string" }] },
		"resource.priority": { types: ["number", "null"] },
		"context.ipCountry": { types: ["string", "null"] },
	},
});

/** A draft with a mistyped fact path and a string operator applied to an array fact. */
export const draftPolicy = {
	resources: { project: { actions: ["read", "update"] } },
	roles: {
		editor: {
			scope: "project",
			rules: [
				{
					effect: "allow",
					permission: "project:update",
					where: {
						all: [
							{ fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
							{ fact: "resource.stauts", operator: "equals", value: "draft" },
							{ fact: "resource.tags", operator: "startsWith", value: "eng-" },
						],
					},
				},
			],
		},
	},
};

/** The corrected policy. Its priority rule draws a warning, which does not block compilation. */
export const fixedPolicy = {
	resources: { project: { actions: ["read", "update"] } },
	roles: {
		editor: {
			scope: "project",
			rules: [
				{
					effect: "allow",
					permission: "project:update",
					where: {
						all: [
							{ fact: "resource.ownerId", operator: "equals", value: { fact: "subject.id" } },
							{ fact: "resource.status", operator: "equals", value: "draft" },
							{ fact: "resource.tags", operator: "contains", value: "eng" },
						],
					},
				},
				{
					effect: "allow",
					permission: "project:read",
					where: { fact: "resource.priority", operator: "greaterThan", value: 2 },
				},
			],
		},
	},
};

const fixed = compilePolicy(fixedPolicy, projectFacts);
if (!fixed.ok) throw new Error("The fixed policy failed its authoring checks");
const authorizer = createAuthorizer(fixed.policy);

export type Outcome = "allowed" | "denied" | "unavailable";

/**
 * Validate the facts the application is about to bind, and decide explicitly what a failure
 * means before binding. This application answers `unavailable`, as it would for a database
 * outage. Validation proves only shape: the caller still loads every fact from its own
 * authoritative, tenant-scoped records.
 */
export function updateProject(
	subject: Subject,
	project: TrustedResource,
	context: { readonly ipCountry: string | null },
	report: (diagnostics: readonly Diagnostic[]) => void = () => {},
): Outcome {
	const facts = validateFacts(projectFacts, { subject, resource: project, context });
	if (!facts.ok) {
		report(facts.diagnostics);
		return "unavailable";
	}
	const decision = authorizer
		.bind({
			subject,
			assignments: [
				{
					subject: { type: subject.type, id: subject.id },
					role: "editor",
					scope: { resource: project.ref, appliesTo: "self" },
				},
			],
			context,
		})
		.check({ permission: "project:update", resource: project });
	return decision.allowed ? "allowed" : "denied";
}

export type Finding = readonly [DiagnosticCode, Diagnostic["severity"], string];

const findings = (diagnostics: readonly Diagnostic[]): Finding[] =>
	diagnostics.map((entry) => [entry.code, entry.severity, entry.pointer] as const);

export interface AuthoringScenario {
	readonly draft: { readonly ok: boolean; readonly findings: readonly Finding[] };
	readonly fixed: { readonly ok: boolean; readonly findings: readonly Finding[] };
	readonly ownerUpdates: Outcome;
	readonly otherUserUpdates: Outcome;
	readonly malformedFacts: { readonly outcome: Outcome; readonly findings: readonly Finding[] };
}

export function authoringScenario(): AuthoringScenario {
	const draft = compilePolicy(draftPolicy, projectFacts);
	const alice: Subject = { type: "user", id: "alice", attributes: { department: "eng" } };
	const bob: Subject = { type: "user", id: "bob", attributes: { department: "eng" } };
	const project = trustedResource({ type: "project", id: "p1" }, [], {
		ownerId: "alice",
		status: "draft",
		tags: ["eng", "q3"],
	});
	// A loader that returned the priority as a string and dropped the owner column.
	const broken = trustedResource({ type: "project", id: "p2" }, [], {
		status: "draft",
		priority: "high",
	});
	let reported: readonly Diagnostic[] = [];
	const malformed = updateProject(alice, broken, { ipCountry: "DE" }, (diagnostics) => {
		reported = diagnostics;
	});
	return {
		draft: { ok: draft.ok, findings: findings(draft.diagnostics) },
		fixed: { ok: fixed.ok, findings: findings(fixed.diagnostics) },
		ownerUpdates: updateProject(alice, project, { ipCountry: "DE" }),
		otherUserUpdates: updateProject(bob, project, { ipCountry: null }),
		malformedFacts: { outcome: malformed, findings: findings(reported) },
	};
}

if (import.meta.main) {
	const scenario = authoringScenario();
	const expected: AuthoringScenario = {
		draft: {
			ok: false,
			findings: [
				["UNKNOWN_FACT", "error", "/roles/editor/rules/0/where/all/1/fact"],
				["INCOMPATIBLE_OPERANDS", "error", "/roles/editor/rules/0/where/all/2/operator"],
			],
		},
		fixed: {
			ok: true,
			findings: [
				["POSSIBLY_UNSUPPORTED_OPERANDS", "warning", "/roles/editor/rules/1/where/operator"],
			],
		},
		ownerUpdates: "allowed",
		otherUserUpdates: "denied",
		malformedFacts: {
			outcome: "unavailable",
			findings: [
				["MISSING_REQUIRED_FACT", "error", "/resource/ownerId"],
				["FACT_TYPE_MISMATCH", "error", "/resource/priority"],
			],
		},
	};
	for (const [name, { ok, findings }] of [
		["draft", scenario.draft],
		["fixed", scenario.fixed],
		[
			"facts",
			{ ok: scenario.malformedFacts.outcome !== "unavailable", ...scenario.malformedFacts },
		],
	] as const) {
		console.log(`${ok ? "ok    " : "failed"}  ${name}`);
		for (const [code, severity, pointer] of findings)
			console.log(`  ${severity} ${code} ${pointer}`);
	}
	console.log(`owner update: ${scenario.ownerUpdates}, other user: ${scenario.otherUserUpdates}`);
	if (JSON.stringify(scenario) !== JSON.stringify(expected)) {
		throw new Error("Authoring recipe scenario did not match the documented results");
	}
}
