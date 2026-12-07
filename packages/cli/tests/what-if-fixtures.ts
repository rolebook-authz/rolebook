import { POLICY } from "./temp.js";

export const BASELINE = {
	...POLICY,
	roles: {
		...POLICY.roles,
		suspended: { scope: "project", rules: [{ effect: "allow", permission: "project:update" }] },
	},
};

/** Viewers gain update, editors lose everything, and a new role denies reads. */
export const CANDIDATE = {
	version: "2.0.0",
	resources: { project: { actions: ["read", "update"] } },
	roles: {
		viewer: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		editor: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
		suspended: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
	},
};

export function request(
	user: string,
	role: string,
	action: string,
	options: { readonly project?: string; readonly field?: string } = {},
) {
	const project = options.project ?? "p1";
	return {
		subject: { type: "user", id: user },
		assignments: [
			{
				subject: { type: "user", id: user },
				role,
				scope: { resource: { type: "project", id: project }, appliesTo: "self" },
			},
		],
		permission: `project:${action}`,
		resource: { ref: { type: "project", id: project }, ancestors: [], attributes: {} },
		...(options.field === undefined ? {} : { field: options.field }),
	};
}

export const CHECKS = {
	checks: [
		{ name: "viewer reads", request: request("vic", "viewer", "read") },
		{ name: "viewer updates", request: request("vic", "viewer", "update") },
		{ request: request("eve", "editor", "update") },
		{ name: "suspended reads", request: request("sam", "suspended", "read") },
		{ name: "editor reads a field", request: request("eve", "editor", "read", { field: "title" }) },
	],
};

/** Checks both policies decide alike. */
export const SAME_CHECKS = { checks: [{ request: request("vic", "viewer", "read") }] };

export const GUARDRAIL = {
	id: "block-updates",
	name: "Block updates",
	status: "draft",
	when: [{ field: "permission", operator: "isAnyOf", values: ["project:update"] }],
	effect: { type: "block" },
};

export function record(id: string, at: string, overrides: Record<string, unknown> = {}) {
	return {
		tenantId: "tenant_a",
		id,
		at,
		subject: { type: "user", id: "vic" },
		principals: [],
		permission: "project:update",
		resource: { ref: { type: "project", id: "p1" }, ancestors: [], attributes: {} },
		context: {},
		dropped: ["subjectAttributes", "resourceAttributes", "context", "principals"],
		coreAllowed: true,
		code: "ALLOWED",
		enforced: [],
		monitored: [],
		...overrides,
	};
}

export const DECISIONS = {
	tenantId: "tenant_a",
	records: [
		record("d3", "2026-11-02T00:00:00Z"),
		record("d1", "2026-11-01T10:00:00Z"),
		record("d2", "2026-11-01T10:00:00Z", { permission: "project:read" }),
		record("d4", "2026-11-01T11:00:00Z", { coreAllowed: false, code: "NOT_GRANTED" }),
		record("old", "2026-10-01T00:00:00Z"),
	],
};

export const ATTESTED = {
	kind: "attested",
	rolebookSnapshot: "s1",
	legacySnapshot: "s1",
	rolebookTime: "t1",
	legacyTime: "t1",
};

export const SHADOW = {
	runId: "run-1",
	maxSamples: 5,
	samples: [
		{ request: request("vic", "viewer", "read"), legacy: "allow", comparability: ATTESTED },
		{ request: request("vic", "viewer", "update"), legacy: "deny", comparability: ATTESTED },
		{
			request: request("vic", "viewer", "read"),
			legacy: "unknown",
			comparability: { kind: "noncomparable", reason: "missing_input" },
		},
	],
};

/** A shadow run in which everything compared matches. */
export const MATCHING_SHADOW = {
	runId: "run-2",
	samples: [
		{ request: request("vic", "viewer", "read"), legacy: "allow", comparability: ATTESTED },
	],
};

/** The candidate without the editor role: an editor check is UNKNOWN_ROLE under it. */
export const CANDIDATE_WITHOUT_EDITOR = {
	...CANDIDATE,
	roles: { viewer: CANDIDATE.roles.viewer, suspended: CANDIDATE.roles.suspended },
};

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

/** A saved `policies.previewImpact` result: one grant gained, one lost. */
export const IMPACT = {
	ok: true,
	code: "PREVIEWED",
	active: { generation: "7", digest: DIGEST_A },
	candidate: { digest: DIGEST_B },
	exhaustive: true,
	changes: [
		{
			subject: { type: "user", id: "vic" },
			resource: { type: "project", id: "p1" },
			label: "update",
			permission: "project:update",
			before: { allowed: false, code: "NOT_GRANTED" },
			after: { allowed: true, code: "ALLOWED" },
		},
		{
			subject: { type: "user", id: "eve" },
			resource: { type: "project", id: "p1" },
			label: "management.members",
			permission: "project:manage_members",
			before: { allowed: true, code: "ALLOWED" },
			after: { allowed: false, code: "NOT_GRANTED" },
		},
	],
	unevaluable: [
		{ subject: { type: "user", id: "gone" }, reason: "SUBJECT_INELIGIBLE" },
		{
			subject: { type: "user", id: "vic" },
			resource: { type: "project", id: "deleted" },
			reason: "RESOURCE_NOT_FOUND",
		},
	],
	summary: {
		pairsEvaluated: 4,
		grantsGained: 1,
		grantsLost: 1,
		subjectsGaining: 1,
		subjectsLosing: 1,
	},
	customRolesLosingAvailability: ["custom:auditor"],
};

/** A preview that found nothing. */
export const QUIET_IMPACT = {
	...IMPACT,
	exhaustive: false,
	changes: [],
	unevaluable: [],
	summary: {
		pairsEvaluated: 3,
		grantsGained: 0,
		grantsLost: 0,
		subjectsGaining: 0,
		subjectsLosing: 0,
	},
	customRolesLosingAvailability: [],
};
