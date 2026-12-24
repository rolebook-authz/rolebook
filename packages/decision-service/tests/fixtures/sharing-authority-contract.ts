// Executable qualification contract for the first-party Sharing authority providers, run against
// the REAL Sharing PostgreSQL and SQLite tables (tests/s16-sharing-authority-*.test.ts). The oracle
// below is computed from the declarative seed in this file, never from the provider's output.
//
// The profile this contract states, clause by clause:
// - existing pair: an eligible, unexpired subject and an existing resource of the scope's tenant
//   load `complete`, and the bytes are a P1 document;
// - assignments: exactly the projection's assignments, ownership (the subject's own, `self`) and
//   every live membership of the subject or one of its projected groups mapped through
//   `memberRoles`, deny roles included, and nothing else;
// - expired memberships: omitted, judged at the database clock;
// - principals: exactly the projected groups;
// - attributes: subject attributes exactly the projection's, resource attributes exactly the
//   configured columns of that tenant's row; ancestry empty (flat);
// - echo: authority profile from the scope binding; scope, model, policy generation and digest
//   from the input;
// - observedAtMs: the database clock, read during the load;
// - sourceRevision: printable ASCII, stable while the evidence is unchanged;
// - isolation: tenants reuse user, team and resource ids with conflicting rows; another tenant's
//   rows never leak, and a resource or subject only the other tenant has is `not_found`;
// - confirmed absence: a missing resource, a fresh ineligible subject, an unconfigured resource or
//   subject type are `not_found`;
// - unavailable: a live policy generation or digest other than the input's, an unknown scope, a
//   custom (unmapped) member role, an unprojected subject (the projection is complete, so a gap
//   is never absence), an expired projection (eligible or not: freshness is judged before
//   eligibility), a tenant whose Sharing hierarchy enrollment has started (also under an alias
//   spelling of its id), a tenant with a team graph (nested teams, also under an alias),
//   missing hierarchy control tables, and an unreachable database are each `unavailable`, never
//   `not_found` and never a complete document.

import { createHash } from "node:crypto";
import { canonicalPolicyJson, definePolicy, type RolebookPolicy } from "@rolebook/core";
import { parseP1 } from "@rolebook/scalars-p1";
import { DOCUMENT_LIMITS } from "../../src/constants.js";
import type {
	AuthorityLoadInput,
	AuthorityLoadResult,
	AuthorityProvider,
	Ref,
} from "../../src/index.js";
import { encodeP1 } from "../../src/p1-encode.js";
import type { SharingScopeBinding } from "../../src/sharing-postgres.js";

export type Engine = "postgres" | "sqlite";

export const POLICY_DOC = {
	version: "4.0.0",
	resources: { project: { actions: ["read", "update", "delete"] } },
	roles: {
		project_owner: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
				{ effect: "allow", permission: "project:delete" },
			],
		},
		project_editor: {
			scope: "project",
			rules: [
				{ effect: "allow", permission: "project:read" },
				{ effect: "allow", permission: "project:update" },
			],
		},
		project_viewer: { scope: "project", rules: [{ effect: "allow", permission: "project:read" }] },
		project_blocked: { scope: "project", rules: [{ effect: "deny", permission: "project:read" }] },
	},
} as const;

export const POLICY_TEXT = JSON.stringify(POLICY_DOC);
export const POLICY_BYTES = new TextEncoder().encode(POLICY_TEXT);
/** The decision service's `policyDigest`; the policy store holds `sha256:` + this. */
export const POLICY_DIGEST = createHash("sha256")
	.update(canonicalPolicyJson(definePolicy(POLICY_DOC as never) as RolebookPolicy), "utf8")
	.digest("hex");
export const MODEL_ID = "model-main";
export const LIVE_GENERATION = "1";
export const DENY_ROLES: ReadonlySet<string> = new Set(["project_blocked"]);
export const MEMBER_ROLES = {
	editor: "project_editor",
	viewer: "project_viewer",
	blocked: "project_blocked",
} as const;
export const OWNERSHIP_ROLE = "project_owner";

export const PAST_MS = Date.parse("2000-01-01T00:00:00.000Z");
export const FUTURE_MS = Date.parse("2999-01-01T00:00:00.000Z");
type Expiry = "past" | "future" | null;
export const expiryMs = (expiry: Expiry): number | null =>
	expiry === null ? null : expiry === "past" ? PAST_MS : FUTURE_MS;

type Scalar = string | number | boolean | null;

export interface SeedAssignment {
	readonly subject: Ref;
	readonly role: string;
	readonly scope: { readonly resource: Ref; readonly appliesTo: "self" | "descendants" };
}

export interface SeedUser {
	readonly eligible: boolean;
	readonly revision: number;
	readonly groups: readonly string[];
	readonly assignments: readonly SeedAssignment[];
	readonly attributes: Readonly<Record<string, Scalar>>;
	readonly expires: Expiry;
}

export interface SeedProject {
	readonly title: string;
	readonly archived: boolean;
	readonly priority: number;
	readonly owner: string;
}

export interface SeedMember {
	readonly project: string;
	readonly subject: Ref;
	readonly role: string;
	readonly expires: Expiry;
}

export interface SeedTenant {
	readonly tenantId: string;
	readonly users: Readonly<Record<string, SeedUser>>;
	readonly projects: Readonly<Record<string, SeedProject>>;
	readonly members: readonly SeedMember[];
}

const user = (id: string): Ref => ({ type: "user", id });
const team = (id: string): Ref => ({ type: "team", id });
const project = (id: string): Ref => ({ type: "project", id });
const self = (subject: Ref, role: string, resource: string): SeedAssignment => ({
	subject,
	role,
	scope: { resource: project(resource), appliesTo: "self" },
});

/**
 * Two tenants whose ids deliberately collide: users `alice` and `frank`, teams `design` and `ops`,
 * and project `p1` exist in both, with conflicting owners, memberships (denies included), roles
 * and attributes. Keyed by decision-service scope id.
 */
export const SEED: Readonly<Record<"acme" | "globex", SeedTenant>> = {
	acme: {
		tenantId: "tenant-acme",
		users: {
			alice: {
				eligible: true,
				revision: 4,
				groups: ["design"],
				assignments: [self(user("alice"), "project_viewer", "p9")],
				attributes: { department: "eng", level: 3, contractor: false, manager: null },
				expires: "future",
			},
			bob: {
				eligible: true,
				revision: 2,
				groups: [],
				assignments: [self(user("bob"), "project_blocked", "p1")],
				attributes: { department: "sales" },
				expires: null,
			},
			frank: {
				eligible: true,
				revision: 1,
				groups: ["ops"],
				assignments: [],
				attributes: {},
				expires: null,
			},
			eve: {
				eligible: true,
				revision: 1,
				groups: [],
				assignments: [],
				attributes: {},
				expires: "past",
			},
			ghost: {
				eligible: false,
				revision: 1,
				groups: [],
				assignments: [],
				attributes: {},
				expires: null,
			},
			// Ineligible AND expired: stale evidence, so `unavailable`, never confirmed absence.
			zed: {
				eligible: false,
				revision: 1,
				groups: [],
				assignments: [],
				attributes: {},
				expires: "past",
			},
		},
		projects: {
			p1: { title: "Roadmap", archived: false, priority: 3, owner: "bob" },
			p2: { title: "Budget", archived: true, priority: 1, owner: "alice" },
			pc: { title: "Custom", archived: false, priority: 0, owner: "bob" },
		},
		members: [
			{ project: "p1", subject: user("alice"), role: "editor", expires: null },
			{ project: "p1", subject: team("design"), role: "viewer", expires: "future" },
			{ project: "p1", subject: user("frank"), role: "viewer", expires: "past" },
			{ project: "p1", subject: team("ops"), role: "editor", expires: null },
			{ project: "p2", subject: team("design"), role: "blocked", expires: null },
			{ project: "pc", subject: user("alice"), role: "custom:auditor", expires: null },
		],
	},
	globex: {
		tenantId: "tenant-globex",
		users: {
			alice: {
				eligible: true,
				revision: 9,
				groups: ["ops"],
				assignments: [],
				attributes: { department: "legal", level: 7 },
				expires: null,
			},
			carol: {
				eligible: true,
				revision: 1,
				groups: ["design"],
				assignments: [self(user("carol"), "project_editor", "p9")],
				attributes: { department: "eng" },
				expires: null,
			},
			frank: {
				eligible: false,
				revision: 3,
				groups: [],
				assignments: [],
				attributes: {},
				expires: null,
			},
		},
		projects: {
			p1: { title: "Launch", archived: true, priority: 9, owner: "alice" },
			p9: { title: "Globex only", archived: false, priority: 2, owner: "carol" },
		},
		members: [
			{ project: "p1", subject: team("ops"), role: "blocked", expires: null },
			{ project: "p1", subject: team("design"), role: "editor", expires: null },
			{ project: "p1", subject: user("bob"), role: "viewer", expires: null },
			{ project: "p9", subject: user("alice"), role: "viewer", expires: "future" },
			{ project: "p9", subject: team("design"), role: "viewer", expires: "past" },
		],
	},
};

export type ScopeId = keyof typeof SEED;
export const SCOPES = Object.keys(SEED) as ScopeId[];

/**
 * A tenant whose Sharing hierarchy enrollment has started (the sticky barrier mark is set). Its
 * hierarchy puts project `p1` under folder `f1`, where `dana` holds an ancestor deny; the flat
 * tables alone show only dana's direct `editor` allow on `p1`. A flat read would serve that allow
 * and miss the deny, so the tenant must be `unavailable`, under its own id and under an alias
 * spelling of it (a case variant, as a case-insensitive key column would accept).
 */
export const ENROLLED: SeedTenant & {
	readonly scopes: Readonly<Record<string, string>>;
	readonly ancestorDeny: { readonly folder: string; readonly subject: Ref; readonly role: string };
} = {
	tenantId: "tenant-umbrella",
	scopes: { umbrella: "tenant-umbrella", "umbrella-alias": "TENANT-Umbrella" },
	ancestorDeny: { folder: "f1", subject: user("dana"), role: "project_blocked" },
	users: {
		dana: {
			eligible: true,
			revision: 1,
			groups: [],
			assignments: [],
			attributes: {},
			expires: null,
		},
	},
	projects: { p1: { title: "Child document", archived: false, priority: 1, owner: "olga" } },
	members: [{ project: "p1", subject: user("dana"), role: "editor", expires: null }],
};
export const ENROLLED_SCOPES = Object.keys(ENROLLED.scopes);

/**
 * A tenant with nested teams and no hierarchy enrollment: team `design` is linked under team
 * `contractors`, which holds a deny on `p1`. A projection names at most the direct team, so the
 * flat tables show only each user's own `viewer` allow. Sharing refuses direct-only reads of such a
 * tenant, and so must the provider, whether or not the projection repeats the direct team.
 */
export const NESTED: SeedTenant & {
	readonly scopes: Readonly<Record<string, string>>;
	readonly edge: { readonly child: string; readonly parent: string };
} = {
	tenantId: "tenant-nested",
	scopes: { nested: "tenant-nested", "nested-alias": "TENANT-Nested" },
	edge: { child: "design", parent: "contractors" },
	users: {
		alice: {
			eligible: true,
			revision: 1,
			groups: ["design"],
			assignments: [],
			attributes: {},
			expires: null,
		},
		cy: {
			eligible: true,
			revision: 1,
			groups: [],
			assignments: [],
			attributes: {},
			expires: null,
		},
	},
	projects: { p1: { title: "Contract work", archived: false, priority: 1, owner: "olga" } },
	members: [
		{ project: "p1", subject: user("alice"), role: "viewer", expires: null },
		{ project: "p1", subject: user("cy"), role: "viewer", expires: null },
		{ project: "p1", subject: team("contractors"), role: "blocked", expires: null },
	],
};
export const NESTED_SCOPES = Object.keys(NESTED.scopes);

/** Every tenant the engines seed: the two contract tenants, the enrolled and the nested one. */
export const SEEDED_TENANTS: readonly SeedTenant[] = [
	...SCOPES.map((scopeId) => SEED[scopeId]),
	ENROLLED,
	NESTED,
];

export const profileFor = (engine: Engine, scopeId: string): string =>
	`rolebook-test/sharing-${engine}/${scopeId}/v1`;

export function scopeBindings(engine: Engine): Map<string, SharingScopeBinding> {
	return new Map([
		...SCOPES.map((scopeId): [string, SharingScopeBinding] => [
			scopeId,
			{ tenantId: SEED[scopeId].tenantId, authorityProfileId: profileFor(engine, scopeId) },
		]),
		...Object.entries({ ...ENROLLED.scopes, ...NESTED.scopes }).map(
			([scopeId, tenantId]): [string, SharingScopeBinding] => [
				scopeId,
				{ tenantId, authorityProfileId: profileFor(engine, scopeId) },
			],
		),
	]);
}

export const ATTRIBUTE_COLUMNS = { title: "title", archived: "archived", priority: "priority" };

// --- The oracle -----------------------------------------------------------------------------

type Outcome = "complete" | "not_found" | "unavailable";

const holdersOf = (scopeId: ScopeId, userId: string): Ref[] => [
	user(userId),
	...(SEED[scopeId].users[userId]?.groups ?? []).map(team),
];
const sameRef = (left: Ref, right: Ref) => left.type === right.type && left.id === right.id;

function relevantMembers(scopeId: ScopeId, userId: string, projectId: string): SeedMember[] {
	const holders = holdersOf(scopeId, userId);
	return SEED[scopeId].members.filter(
		(member) =>
			member.project === projectId && holders.some((holder) => sameRef(holder, member.subject)),
	);
}

export function expectedOutcome(scopeId: ScopeId, userId: string, projectId: string): Outcome {
	const tenant = SEED[scopeId];
	const seedUser = Object.hasOwn(tenant.users, userId) ? tenant.users[userId] : undefined;
	if (!Object.hasOwn(tenant.projects, projectId)) return "not_found";
	// The projection is complete: no row is a gap. Freshness is judged before eligibility.
	if (seedUser === undefined || seedUser.expires === "past") return "unavailable";
	if (!seedUser.eligible) return "not_found";
	const unmapped = relevantMembers(scopeId, userId, projectId).some(
		(member) => member.expires !== "past" && !Object.hasOwn(MEMBER_ROLES, member.role),
	);
	return unmapped ? "unavailable" : "complete";
}

export function expectedAssignments(
	scopeId: ScopeId,
	userId: string,
	projectId: string,
): SeedAssignment[] {
	const tenant = SEED[scopeId];
	const seedUser = tenant.users[userId] as SeedUser;
	const result = [...seedUser.assignments];
	if ((tenant.projects[projectId] as SeedProject).owner === userId)
		result.push(self(user(userId), OWNERSHIP_ROLE, projectId));
	for (const member of relevantMembers(scopeId, userId, projectId))
		if (member.expires !== "past")
			result.push(
				self(member.subject, MEMBER_ROLES[member.role as keyof typeof MEMBER_ROLES], projectId),
			);
	return result;
}

export function expectedResourceAttributes(
	engine: Engine,
	scopeId: ScopeId,
	projectId: string,
): Record<string, Scalar> {
	const row = SEED[scopeId].projects[projectId] as SeedProject;
	// SQLite has no boolean type: the application column stores 0/1, and the provider reports the
	// stored integer, never a reinterpretation.
	const archived = engine === "postgres" ? row.archived : row.archived ? 1 : 0;
	return { title: row.title, archived, priority: row.priority };
}

function key(value: unknown): string {
	return JSON.stringify(value, (_key, node: unknown) =>
		node !== null && typeof node === "object" && !Array.isArray(node)
			? Object.fromEntries(
					Object.entries(node as object).sort(([left], [right]) => (left < right ? -1 : 1)),
				)
			: node,
	);
}

const sortedKeys = (values: readonly unknown[]): string[] => values.map(key).sort();

// --- The contract ---------------------------------------------------------------------------

export interface ContractSource {
	readonly engine: Engine;
	readonly provider: AuthorityProvider;
	/** The same configuration over a database that cannot be reached. */
	readonly offline: AuthorityProvider;
	/** The same database, with a hierarchy control prefix whose tables were never migrated. */
	readonly uncontrolled: AuthorityProvider;
	/** Reads the database clock, as integer Unix milliseconds. */
	dbNowMs(): Promise<number>;
}

export function loadInput(
	scopeId: string,
	subject: Ref,
	resource: Ref,
	overrides: Partial<AuthorityLoadInput> = {},
): AuthorityLoadInput {
	return {
		scopeId,
		actorId: "contract-runner",
		subject,
		resource,
		permission: `${resource.type}:read`,
		modelId: MODEL_ID,
		policyGeneration: LIVE_GENERATION,
		policyDigest: POLICY_DIGEST,
		requestId: "0".repeat(32),
		signal: new AbortController().signal,
		deadlineMonotonicMs: 0,
		...overrides,
	};
}

type Document = Record<string, unknown> & {
	binding: Record<string, unknown> & { subject: Record<string, unknown>; assignments: unknown[] };
	resource: Record<string, unknown>;
};

export function decode(result: AuthorityLoadResult): Document | undefined {
	if (result.kind !== "complete") return undefined;
	const parsed = parseP1(result.bytes, DOCUMENT_LIMITS);
	return parsed.ok ? (parsed.value as Document) : undefined;
}

const PRINTABLE = /^[\x20-\x7e]{1,128}$/;

async function checkCompletePair(
	source: ContractSource,
	scopeId: ScopeId,
	userId: string,
	projectId: string,
	violations: string[],
): Promise<string | undefined> {
	const label = `${scopeId}/${userId}/${projectId}`;
	const before = await source.dbNowMs();
	const result = await source.provider.load(loadInput(scopeId, user(userId), project(projectId)));
	const after = await source.dbNowMs();
	if (result.kind !== "complete") {
		violations.push(`existing pair: ${label} is ${result.kind}`);
		return undefined;
	}
	const document = decode(result);
	if (document === undefined) {
		violations.push(`existing pair: ${label} is not P1`);
		return undefined;
	}
	const expected = expectedAssignments(scopeId, userId, projectId);
	const actual = document.binding.assignments;
	const actualKeys = sortedKeys(actual);
	if (key(actualKeys) !== key(sortedKeys(expected))) {
		const missingDeny = expected.some(
			(entry) => DENY_ROLES.has(entry.role) && !actualKeys.includes(key(entry)),
		);
		const expired = relevantMembers(scopeId, userId, projectId)
			.filter((member) => member.expires === "past")
			.some((member) =>
				actual.some(
					(entry) =>
						key((entry as SeedAssignment).subject) === key(member.subject) &&
						(entry as SeedAssignment).role ===
							MEMBER_ROLES[member.role as keyof typeof MEMBER_ROLES],
				),
			);
		violations.push(
			missingDeny
				? `assignments: ${label} deny assignments missing`
				: expired
					? `expired membership: ${label} carries an expired membership`
					: `assignments: ${label} differ from the source`,
		);
	}
	const groups = (SEED[scopeId].users[userId] as SeedUser).groups.map(team);
	if (
		key(sortedKeys((document.binding["principals"] as unknown[]) ?? [])) !== key(sortedKeys(groups))
	)
		violations.push(`principals: ${label} differ from the projected groups`);
	if (
		key(document.binding.subject["attributes"]) !==
		key((SEED[scopeId].users[userId] as SeedUser).attributes)
	)
		violations.push(`subject attributes: ${label} differ from the projection`);
	if (
		key(document.resource["attributes"]) !==
		key(expectedResourceAttributes(source.engine, scopeId, projectId))
	)
		violations.push(`resource attributes: ${label} differ from the tenant's row`);
	if (key(document.resource["ancestors"]) !== "[]")
		violations.push(`ancestry: ${label} is not flat`);
	if (
		document["scopeId"] !== scopeId ||
		document["authorityProfileId"] !== profileFor(source.engine, scopeId) ||
		document["modelId"] !== MODEL_ID ||
		document["policyGeneration"] !== LIVE_GENERATION ||
		document["policyDigest"] !== POLICY_DIGEST ||
		document["complete"] !== true
	)
		violations.push(`scope echo: ${label} does not echo the scope binding and input`);
	const observed = document["observedAtMs"];
	if (typeof observed !== "number" || observed < before || observed > after)
		violations.push(`observedAtMs: ${label} is not the database clock during the load`);
	const revision = document["sourceRevision"];
	if (typeof revision !== "string" || !PRINTABLE.test(revision)) {
		violations.push(`sourceRevision: ${label} is not printable ASCII of 1..128`);
		return undefined;
	}
	return revision;
}

function describeUnexpected(
	scopeId: ScopeId,
	userId: string,
	projectId: string,
	expected: Outcome,
	actual: string,
): string {
	const label = `${scopeId}/${userId}/${projectId}`;
	if (expected === "not_found") {
		// The pair is a leak witness when another tenant could have answered it: the resource exists
		// only there, or the subject is eligible only there.
		const eligible = (scope: ScopeId) => SEED[scope].users[userId]?.eligible === true;
		const hasProject = (scope: ScopeId) => Object.hasOwn(SEED[scope].projects, projectId);
		const foreign = SCOPES.some(
			(other) =>
				other !== scopeId &&
				(hasProject(scopeId) ? !eligible(scopeId) && eligible(other) : hasProject(other)),
		);
		return foreign
			? `isolation: ${label} is ${actual}, another tenant's row leaked`
			: `confirmed absence: ${label} is ${actual}`;
	}
	const seedUser = Object.hasOwn(SEED[scopeId].users, userId)
		? SEED[scopeId].users[userId]
		: undefined;
	if (seedUser === undefined) {
		// A subject projected only in another tenant answering from there is a leak.
		const foreign = SCOPES.some(
			(other) => other !== scopeId && SEED[other].users[userId]?.eligible === true,
		);
		return foreign && actual === "complete"
			? `isolation: ${label} is ${actual}, another tenant's row leaked`
			: `unprojected subject: ${label} is ${actual}`;
	}
	return seedUser.expires === "past"
		? `expired projection: ${label} is ${actual}`
		: `custom role: ${label} is ${actual}`;
}

/**
 * Runs every clause against `source`. Returns violation descriptions; an empty list means the
 * provider met the whole contract.
 */
export async function runSharingAuthorityContract(source: ContractSource): Promise<string[]> {
	const violations: string[] = [];
	const users = [...new Set(SCOPES.flatMap((scopeId) => Object.keys(SEED[scopeId].users)))];
	users.push("nobody");
	const projects = [...new Set(SCOPES.flatMap((scopeId) => Object.keys(SEED[scopeId].projects)))];
	projects.push("no-such-project");
	const revisions = new Map<string, string>();
	for (const scopeId of SCOPES)
		for (const userId of users)
			for (const projectId of projects) {
				const expected = expectedOutcome(scopeId, userId, projectId);
				if (expected === "complete") {
					const revision = await checkCompletePair(source, scopeId, userId, projectId, violations);
					if (revision !== undefined) revisions.set(`${scopeId}/${userId}/${projectId}`, revision);
					continue;
				}
				const result = await source.provider.load(
					loadInput(scopeId, user(userId), project(projectId)),
				);
				if (result.kind !== expected)
					violations.push(describeUnexpected(scopeId, userId, projectId, expected, result.kind));
			}

	// sourceRevision is stable while the evidence is unchanged, and differs across tenants.
	const again = decode(
		await source.provider.load(loadInput("acme", user("alice"), project("p1"))),
	)?.["sourceRevision"];
	if (again !== revisions.get("acme/alice/p1"))
		violations.push("sourceRevision: not stable while the source is unchanged");
	if (revisions.get("acme/alice/p1") === revisions.get("globex/alice/p1"))
		violations.push("sourceRevision: identical across tenants");

	const confirmedAbsent: [string, AuthorityLoadInput][] = [
		["unconfigured resource type", loadInput("acme", user("alice"), { type: "folder", id: "p1" })],
		["unconfigured subject type", loadInput("acme", team("design"), project("p1"))],
	];
	for (const [name, input] of confirmedAbsent) {
		const result = await source.provider.load(input);
		if (result.kind !== "not_found")
			violations.push(`confirmed absence: ${name} is ${result.kind}`);
	}

	const unavailable: [string, AuthorityLoadInput][] = [
		[
			"policy generation",
			loadInput("acme", user("alice"), project("p1"), { policyGeneration: "2" }),
		],
		[
			"policy digest",
			loadInput("acme", user("alice"), project("p1"), { policyDigest: "f".repeat(64) }),
		],
		["unknown scope", loadInput("initech", user("alice"), project("p1"))],
	];
	for (const [name, input] of unavailable) {
		const result = await source.provider.load(input);
		if (result.kind !== "unavailable") violations.push(`${name}: mismatch is ${result.kind}`);
	}
	const offline = await source.offline.load(loadInput("acme", user("alice"), project("p1")));
	if (offline.kind !== "unavailable")
		violations.push(`unavailable source: an unreachable database is ${offline.kind}`);
	const uncontrolled = await source.uncontrolled.load(
		loadInput("acme", user("alice"), project("p1")),
	);
	if (uncontrolled.kind !== "unavailable")
		violations.push(`missing control tables: acme/alice/p1 is ${uncontrolled.kind}`);

	// Hierarchy enrollment: never served flat, under the tenant's own id or an alias of it.
	for (const scopeId of ENROLLED_SCOPES) {
		const result = await source.provider.load(loadInput(scopeId, user("dana"), project("p1")));
		if (result.kind !== "unavailable")
			violations.push(`hierarchy enrollment: ${scopeId}/dana/p1 is ${result.kind}`);
	}

	// Nested teams: never served from direct memberships alone.
	for (const scopeId of NESTED_SCOPES)
		for (const userId of Object.keys(NESTED.users)) {
			const result = await source.provider.load(loadInput(scopeId, user(userId), project("p1")));
			if (result.kind !== "unavailable")
				violations.push(`nested teams: ${scopeId}/${userId}/p1 is ${result.kind}`);
		}
	return violations;
}

// --- Faulty adapters (negative witnesses) ---------------------------------------------------

export type Fault =
	| "drop_denies"
	| "drop_principals"
	| "drop_subject_attributes"
	| "drop_resource_attributes"
	| "keep_expired_memberships"
	| "wrong_scope_echo"
	| "cross_tenant_fallback"
	| "missing_as_empty"
	| "ignore_live_policy"
	| "default_scope"
	| "unavailable_as_not_found"
	| "unavailable_as_empty"
	| "stale_observed_at"
	| "unstable_revision"
	| "malformed_bytes"
	| "ignore_enrollment"
	| "ignore_group_graph"
	| "unprojected_as_absent"
	| "eligibility_before_freshness";

/** The clause each fault must be caught by. */
export const FAULT_CLAUSES: Readonly<Record<Fault, readonly string[]>> = {
	drop_denies: ["assignments: acme/alice/p2 deny assignments missing"],
	drop_principals: ["principals:"],
	drop_subject_attributes: ["subject attributes:"],
	drop_resource_attributes: ["resource attributes:"],
	keep_expired_memberships: ["expired membership: acme/frank/p1"],
	wrong_scope_echo: ["scope echo:"],
	cross_tenant_fallback: ["isolation: acme/alice/p9", "isolation: globex/alice/p2"],
	missing_as_empty: ["confirmed absence: acme/alice/no-such-project", "isolation:"],
	ignore_live_policy: ["policy generation:", "policy digest:"],
	default_scope: ["unknown scope:"],
	unavailable_as_not_found: [
		"custom role: acme/alice/pc",
		"expired projection: acme/eve/p1",
		"expired projection: acme/zed/p1",
		"unprojected subject: acme/nobody/p1",
		"unavailable source:",
		"missing control tables:",
		"hierarchy enrollment: umbrella/dana/p1",
		"nested teams: nested/alice/p1",
	],
	unavailable_as_empty: [
		"custom role: acme/alice/pc",
		"unavailable source:",
		"missing control tables:",
		"hierarchy enrollment: umbrella/dana/p1",
		"nested teams: nested/alice/p1",
	],
	stale_observed_at: ["observedAtMs:"],
	unstable_revision: ["sourceRevision: not stable"],
	malformed_bytes: ["existing pair: acme/alice/p1 is not P1"],
	ignore_enrollment: [
		"hierarchy enrollment: umbrella/dana/p1",
		"hierarchy enrollment: umbrella-alias/dana/p1",
	],
	ignore_group_graph: [
		"nested teams: nested/alice/p1",
		"nested teams: nested/cy/p1",
		"nested teams: nested-alias/alice/p1",
	],
	unprojected_as_absent: [
		"unprojected subject: acme/nobody/p1",
		"unprojected subject: globex/bob/p1",
	],
	eligibility_before_freshness: ["expired projection: acme/zed/p1"],
};

const complete = (document: unknown): AuthorityLoadResult => ({
	kind: "complete",
	bytes: encodeP1(document),
});

function emptyDocument(input: AuthorityLoadInput, engine: Engine): unknown {
	return {
		authorityProfileId: profileFor(engine, input.scopeId),
		scopeId: input.scopeId,
		modelId: input.modelId,
		policyGeneration: input.policyGeneration,
		policyDigest: input.policyDigest,
		observedAtMs: Date.now(),
		sourceRevision: "empty",
		complete: true,
		binding: { subject: { ...input.subject }, assignments: [] },
		resource: { ref: { ...input.resource }, ancestors: [], attributes: {} },
	};
}

/** Wraps an honest provider so that it breaks exactly one clause. */
export function faultyProvider(
	inner: AuthorityProvider,
	fault: Fault,
	engine: Engine,
): AuthorityProvider {
	let loads = 0;
	const patch = async (
		input: AuthorityLoadInput,
		edit: (document: Document) => void,
	): Promise<AuthorityLoadResult> => {
		const result = await inner.load(input);
		const document = decode(result);
		if (document === undefined) return result;
		edit(document);
		return complete(document);
	};
	const echo = (document: Document, input: AuthorityLoadInput) => {
		document["scopeId"] = input.scopeId;
		document["authorityProfileId"] = profileFor(engine, input.scopeId);
		document["policyGeneration"] = input.policyGeneration;
		document["policyDigest"] = input.policyDigest;
	};
	const load = async (input: AuthorityLoadInput): Promise<AuthorityLoadResult> => {
		switch (fault) {
			case "drop_denies":
				return patch(input, (document) => {
					document.binding.assignments = document.binding.assignments.filter(
						(entry) => !DENY_ROLES.has((entry as SeedAssignment).role),
					);
				});
			case "drop_principals":
				return patch(input, (document) => delete document.binding["principals"]);
			case "drop_subject_attributes":
				return patch(input, (document) => delete document.binding.subject["attributes"]);
			case "drop_resource_attributes":
				return patch(input, (document) => {
					document.resource["attributes"] = {};
				});
			case "keep_expired_memberships":
				return patch(input, (document) => {
					// An adapter that ignores `expires_at`.
					const scopeId = input.scopeId as ScopeId;
					for (const member of relevantMembers(scopeId, input.subject.id, input.resource.id))
						if (member.expires === "past")
							document.binding.assignments.push(
								self(
									member.subject,
									MEMBER_ROLES[member.role as keyof typeof MEMBER_ROLES],
									input.resource.id,
								),
							);
				});
			case "wrong_scope_echo":
				return patch(input, (document) => {
					document["scopeId"] = "elsewhere";
				});
			case "cross_tenant_fallback": {
				// An adapter that falls back to another tenant when the requested one has no row.
				const result = await inner.load(input);
				if (result.kind !== "not_found" || !SCOPES.includes(input.scopeId as ScopeId))
					return result;
				const other = SCOPES.find((scopeId) => scopeId !== input.scopeId) as ScopeId;
				return patch({ ...input, scopeId: other }, (document) => echo(document, input));
			}
			case "missing_as_empty": {
				const result = await inner.load(input);
				return result.kind === "not_found" ? complete(emptyDocument(input, engine)) : result;
			}
			case "ignore_live_policy":
				// An adapter that never compares the live policy pointer with the input.
				return patch(
					{ ...input, policyGeneration: LIVE_GENERATION, policyDigest: POLICY_DIGEST },
					(document) => echo(document, input),
				);
			case "default_scope":
				if (SCOPES.includes(input.scopeId as ScopeId)) return inner.load(input);
				return patch({ ...input, scopeId: "acme" }, (document) => echo(document, input));
			case "unavailable_as_not_found": {
				const result = await inner.load(input);
				return result.kind === "unavailable" ? { kind: "not_found" } : result;
			}
			case "unavailable_as_empty": {
				const result = await inner.load(input);
				return result.kind === "unavailable" ? complete(emptyDocument(input, engine)) : result;
			}
			case "stale_observed_at":
				return patch(input, (document) => {
					document["observedAtMs"] = (document["observedAtMs"] as number) - 60_000;
				});
			case "unstable_revision":
				return patch(input, (document) => {
					document["sourceRevision"] = `r${++loads}`;
				});
			case "ignore_enrollment": {
				// An adapter that never probes the hierarchy control tables: it serves the enrolled
				// tenant's flat rows (dana's direct allow) and misses the folder's ancestor deny.
				const result = await inner.load(input);
				if (!ENROLLED_SCOPES.includes(input.scopeId) || result.kind !== "unavailable")
					return result;
				const document = emptyDocument(input, engine) as Document;
				document.binding.assignments = ENROLLED.members.map((member) =>
					self(
						member.subject,
						MEMBER_ROLES[member.role as keyof typeof MEMBER_ROLES],
						member.project,
					),
				);
				return complete(document);
			}
			case "ignore_group_graph": {
				// An adapter that never looks for a team graph: it serves the user's own allow and
				// misses the parent team's deny.
				const result = await inner.load(input);
				if (!NESTED_SCOPES.includes(input.scopeId) || result.kind !== "unavailable") return result;
				const document = emptyDocument(input, engine) as Document;
				document.binding.assignments = [self({ ...input.subject }, MEMBER_ROLES.viewer, "p1")];
				return complete(document);
			}
			case "unprojected_as_absent": {
				// An adapter that reads a missing projection row as confirmed absence.
				const result = await inner.load(input);
				const tenant = SEED[input.scopeId as ScopeId];
				return result.kind === "unavailable" &&
					tenant !== undefined &&
					!Object.hasOwn(tenant.users, input.subject.id)
					? { kind: "not_found" }
					: result;
			}
			case "eligibility_before_freshness": {
				// An adapter that accepts `eligible = false` before judging the row's expiry.
				const result = await inner.load(input);
				const seedUser = SEED[input.scopeId as ScopeId]?.users[input.subject.id];
				return result.kind === "unavailable" && seedUser?.eligible === false
					? { kind: "not_found" }
					: result;
			}
			case "malformed_bytes": {
				const result = await inner.load(input);
				return result.kind === "complete"
					? { kind: "complete", bytes: Uint8Array.of(0xef, 0xbb, 0xbf, ...result.bytes) }
					: result;
			}
		}
	};
	return { load };
}

/** An offline wrapper for the faulty `unavailable source` witnesses. */
export function withOffline(
	source: ContractSource,
	wrap: (provider: AuthorityProvider) => AuthorityProvider,
): ContractSource {
	return {
		...source,
		provider: wrap(source.provider),
		offline: wrap(source.offline),
		uncontrolled: wrap(source.uncontrolled),
	};
}
