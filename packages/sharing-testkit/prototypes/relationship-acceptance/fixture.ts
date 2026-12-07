/**
 * ROLEBOOK-71 acceptance: loads and validates `fixtures/relationship-acceptance-v1.json`.
 *
 * The fixture is hand-authored desired behaviour of the amended contract (N71-D). The loader
 * checks it three ways and computes nothing a case expects: the closed JSON Schema, explicit size
 * bounds, and the rules a schema cannot state (known policies and capabilities, and that a case
 * using a recursive policy says it needs the Core extension). Test-only: outside every `src/`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type JsonSchema, validateJsonSchema } from "../relationship/json-schema.js";
import {
	CAPABILITIES,
	type Capability,
	caseDisposition,
	unimplementedCapabilities,
} from "./capabilities.js";
import schema from "./relationship-acceptance-v1.schema.json";

export const ACCEPTANCE_SCHEMA: JsonSchema = schema as JsonSchema;
export const ACCEPTANCE_PATH = join(
	import.meta.dir,
	"../../fixtures/relationship-acceptance-v1.json",
);
export const RECURSIVE_ANCESTRY = "core.recursive-ancestry/1";

/** Loader bounds. They bound the fixture, not production; none is a product limit. */
export const BOUNDS = Object.freeze({
	cases: 96,
	items: 32,
	keys: 32,
	text: 480,
	expandedAssignments: 300,
});

export interface Ref {
	readonly type: string;
	readonly id: string;
}

export interface FixtureRule {
	readonly effect: "allow" | "deny";
	readonly permission: string;
	readonly fields?: readonly string[];
}

export interface FixtureRole {
	readonly scope: string;
	readonly rules: readonly FixtureRule[];
}

export interface FixtureResource {
	readonly actions: readonly string[];
	readonly parent?: string;
	readonly recursive?: unknown;
	readonly repeat?: unknown;
}

export interface FixturePolicy {
	readonly version?: string;
	readonly resources: Readonly<Record<string, FixtureResource>>;
	readonly roles: Readonly<Record<string, FixtureRole>>;
}

export interface DerivedPolicy {
	readonly sameAs: string;
	readonly recursive: readonly string[];
}

export interface AssignmentEntry {
	readonly subject: string;
	readonly role: string;
	readonly on: string;
	readonly appliesTo: "self" | "descendants";
}

export interface AssignmentGrid {
	readonly grid: {
		readonly subjects: readonly string[];
		readonly role: string;
		readonly on: readonly string[];
		readonly appliesTo: "self" | "descendants";
	};
}

export type AssignmentSpec = AssignmentEntry | AssignmentGrid;

/** Core's `RoleAssignment`, written out so this module needs nothing from Core. */
export interface ExpandedAssignment {
	readonly subject: Ref;
	readonly role: string;
	readonly scope: { readonly resource: Ref; readonly appliesTo: "self" | "descendants" };
}

export type CoreCode = "ALLOWED" | "NOT_GRANTED" | "EXPLICIT_DENY";
export type UnavailableReason =
	| "cycle"
	| "lineage_depth_exceeded"
	| "principal_cap"
	| "assignment_cap";

interface CaseBase {
	readonly id: string;
	readonly requires: readonly string[];
	readonly derivation: string;
	readonly research?: string;
}

export interface PolicyCase extends CaseBase {
	readonly kind: "policy";
	readonly policy: FixturePolicy;
	readonly expected:
		| { readonly outcome: "accepted" }
		| {
				readonly outcome: "refused";
				readonly code: "MALFORMED_RESOURCE";
				readonly message:
					| "resource definition is malformed"
					| "resource parents contain a cycle"
					| "resource parent chain exceeds the ancestry limit";
		  };
}

export interface ChainCase extends CaseBase {
	readonly kind: "chain";
	readonly policy: string;
	readonly resource: string;
	readonly ancestors: readonly string[];
	readonly expected:
		| { readonly outcome: "valid" }
		| {
				readonly outcome: "refused";
				readonly code: "RESOURCE_MISMATCH" | "INVALID_REQUEST";
				readonly reason: string;
		  };
}

export interface LineageSpec {
	readonly direct: readonly string[];
	readonly parents: readonly { readonly child: string; readonly parent: string }[];
}

export interface DecidedExpectation {
	readonly code: CoreCode;
	readonly role?: string;
	readonly via?: string;
}

export interface DecisionCheck {
	readonly subject: string;
	readonly principals?: readonly string[];
	readonly lineage?: LineageSpec;
	readonly permission: string;
	readonly field?: string;
	readonly expected: DecidedExpectation | { readonly unavailable: UnavailableReason };
}

export interface DecisionCase extends CaseBase {
	readonly kind: "decision";
	readonly policy: string;
	readonly resource: string;
	readonly ancestors: readonly string[];
	readonly assignments: readonly AssignmentSpec[];
	readonly checks: readonly DecisionCheck[];
}

export interface PreflightSubject {
	readonly subject: string;
	readonly principals?: readonly string[];
	readonly before: CoreCode;
	readonly after: CoreCode;
}

export interface PreflightCase extends CaseBase {
	readonly kind: "preflight";
	readonly policy: string;
	readonly permission: string;
	readonly resource: string;
	readonly before: readonly string[];
	readonly after: readonly string[];
	readonly assignments: readonly AssignmentSpec[];
	readonly universe: readonly PreflightSubject[];
	readonly outsideUniverse: readonly PreflightSubject[];
	readonly expected: { readonly widened: readonly string[] };
}

export interface SharingAuthorized {
	readonly code: "ALLOWED" | "FORBIDDEN" | "NOT_FOUND_OR_DENIED";
	readonly core?: CoreCode;
	readonly role?: string;
	readonly via?: string;
}

export interface SharingCommandSpec {
	readonly kind:
		| "grantRole"
		| "changeRole"
		| "revokeMember"
		| "transferOwnership"
		| "issueInvitation"
		| "acceptInvitation"
		| "revokeInvitation";
	readonly subject?: string;
	readonly role?: string;
	readonly expiresAt?: string;
	readonly to?: string;
	readonly recipient?: string;
	readonly invitationExpiresAt?: string;
	readonly invitation?: string;
}

export type SharingStep =
	| { readonly op: "clock"; readonly at: string }
	| {
			readonly op: "authorize";
			readonly actor: string;
			readonly action: string;
			readonly expect: SharingAuthorized;
	  }
	| {
			readonly op: "execute";
			readonly actor: string;
			readonly command: SharingCommandSpec;
			readonly saveInvitationAs?: string;
			readonly expect: string;
	  }
	| { readonly op: "revision"; readonly expect: string };

export interface SeedMembership {
	readonly subject: string;
	readonly role: string;
	readonly expiresAt?: string;
}

export interface SharingCase extends CaseBase {
	readonly kind: "sharing";
	readonly start: string;
	readonly seed: { readonly memberships: readonly SeedMembership[] };
	readonly groups?: readonly { readonly subject: string; readonly groups: readonly string[] }[];
	readonly identityAssignments?: readonly AssignmentEntry[];
	readonly evidence?: { readonly actor: string; readonly validUntil: string };
	readonly steps: readonly SharingStep[];
}

export type AcceptanceCase = PolicyCase | ChainCase | DecisionCase | PreflightCase | SharingCase;

export interface SharingLabSpec {
	readonly tenant: string;
	readonly tenantScope: string;
	readonly policy: string;
	readonly resource: string;
	readonly ancestors: readonly string[];
	readonly owner: string;
	readonly ownershipRole: string;
	readonly memberRoles: Readonly<Record<string, string>>;
	readonly actions: Readonly<Record<string, string>>;
	readonly management: {
		readonly members: string;
		readonly invitations: string;
		readonly ownership: string;
	};
}

export interface AcceptanceFixture {
	readonly suite: "relationship-acceptance";
	readonly version: 1;
	readonly contract: "N71-D/2026-11-12";
	readonly policies: Readonly<Record<string, FixturePolicy | DerivedPolicy>>;
	readonly sharingLab: SharingLabSpec;
	readonly cases: readonly AcceptanceCase[];
}

export class AcceptanceFixtureError extends Error {
	readonly problems: readonly string[];

	constructor(problems: readonly string[]) {
		super(`The relationship acceptance fixture is invalid:\n${problems.join("\n")}`);
		this.name = "AcceptanceFixtureError";
		this.problems = problems;
	}
}

/** `type:id`, split at the first colon: an id may itself hold a colon, a type never does. */
export function parseRef(text: string): Ref {
	const separator = text.indexOf(":");
	if (separator <= 0 || separator === text.length - 1)
		throw new Error(`Malformed reference ${JSON.stringify(text)}.`);
	return { type: text.slice(0, separator), id: text.slice(separator + 1) };
}

export function refText(ref: Ref): string {
	return `${ref.type}:${ref.id}`;
}

/** The policy a derived entry is built from, or `undefined` for a policy written out in full. */
export function basePolicyName(fixture: AcceptanceFixture, name: string): string | undefined {
	const entry = Object.hasOwn(fixture.policies, name) ? fixture.policies[name] : undefined;
	return entry !== undefined && "sameAs" in entry ? entry.sameAs : undefined;
}

/** A named policy as Core would be given it; a derived one differs from its base by the flag only. */
export function resolvePolicy(fixture: AcceptanceFixture, name: string): FixturePolicy {
	const entry = Object.hasOwn(fixture.policies, name) ? fixture.policies[name] : undefined;
	if (entry === undefined) throw new Error(`Unknown fixture policy ${name}.`);
	if (!("sameAs" in entry)) return entry;
	const base = Object.hasOwn(fixture.policies, entry.sameAs)
		? fixture.policies[entry.sameAs]
		: undefined;
	if (base === undefined || "sameAs" in base)
		throw new Error(`Fixture policy ${name} must derive from a policy written out in full.`);
	const resources: Record<string, FixtureResource> = {};
	for (const [type, definition] of Object.entries(base.resources))
		resources[type] = entry.recursive.includes(type)
			? { ...definition, recursive: true }
			: definition;
	return { ...base, resources };
}

/** Whether any resource definition carries the `recursive` key, whatever its value. */
export function mentionsRecursive(policy: FixturePolicy): boolean {
	return Object.values(policy.resources).some((definition) =>
		Object.hasOwn(definition, "recursive"),
	);
}

/** Core assignments in the order written; a grid yields its subjects outermost. */
export function expandAssignments(specs: readonly AssignmentSpec[]): ExpandedAssignment[] {
	const expanded: ExpandedAssignment[] = [];
	const add = (subject: string, role: string, on: string, appliesTo: "self" | "descendants") =>
		expanded.push({
			subject: parseRef(subject),
			role,
			scope: { resource: parseRef(on), appliesTo },
		});
	for (const spec of specs) {
		if ("grid" in spec) {
			for (const subject of spec.grid.subjects)
				for (const on of spec.grid.on) add(subject, spec.grid.role, on, spec.grid.appliesTo);
		} else add(spec.subject, spec.role, spec.on, spec.appliesTo);
	}
	return expanded;
}

function boundProblems(value: unknown, path: string, problems: string[]): void {
	if (typeof value === "string") {
		if (value.length > BOUNDS.text)
			problems.push(`${path}: is longer than ${BOUNDS.text} characters`);
		return;
	}
	if (Array.isArray(value)) {
		const limit = path === "/cases" ? BOUNDS.cases : BOUNDS.items;
		if (value.length > limit) problems.push(`${path}: has more than ${limit} items`);
		for (const [index, entry] of value.entries())
			boundProblems(entry, `${path}/${index}`, problems);
		return;
	}
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value);
		if (path !== "/policies" && !path.endsWith("/roles") && entries.length > BOUNDS.keys)
			problems.push(`${path}: has more than ${BOUNDS.keys} keys`);
		for (const [key, entry] of entries) boundProblems(entry, `${path}/${key}`, problems);
	}
}

const CASE_SCHEMAS: Readonly<Record<string, string>> = {
	policy: "policyCase",
	chain: "chainCase",
	decision: "decisionCase",
	preflight: "preflightCase",
	sharing: "sharingCase",
};

/** A failing case, validated again against its own kind so the message names the real field. */
function caseDiagnostics(document: unknown): string[] {
	if (document === null || typeof document !== "object") return [];
	const cases = (document as { cases?: unknown }).cases;
	if (!Array.isArray(cases) || typeof ACCEPTANCE_SCHEMA !== "object") return [];
	const problems: string[] = [];
	for (const [index, entry] of cases.entries()) {
		const kind = (entry as { kind?: unknown } | null)?.kind;
		const definition = typeof kind === "string" ? CASE_SCHEMAS[kind] : undefined;
		if (definition === undefined) continue;
		const kindSchema: JsonSchema = {
			$defs: ACCEPTANCE_SCHEMA.$defs,
			$ref: `#/$defs/${definition}`,
		};
		for (const problem of validateJsonSchema(kindSchema, entry))
			problems.push(`/cases/${index} as ${kind}${problem}`);
	}
	return problems;
}

const COMMAND_FIELDS: Readonly<Record<SharingCommandSpec["kind"], readonly string[]>> = {
	grantRole: ["subject", "role"],
	changeRole: ["subject", "role"],
	revokeMember: ["subject"],
	transferOwnership: ["to"],
	issueInvitation: ["recipient", "role", "invitationExpiresAt"],
	acceptInvitation: ["invitation"],
	revokeInvitation: ["invitation"],
};

function sharingProblems(entry: SharingCase, lab: SharingLabSpec, at: string): string[] {
	const problems: string[] = [];
	if (entry.requires.some((id) => !id.startsWith("sharing.")))
		problems.push(`${at}: a sharing case runs on a flat policy and may require only sharing.*`);
	for (const membership of entry.seed.memberships)
		if (!Object.hasOwn(lab.memberRoles, membership.role))
			problems.push(`${at}: seeded role ${membership.role} is not a member role of the lab`);
	const saved = new Set<string>();
	for (const [index, step] of entry.steps.entries()) {
		if (step.op === "authorize" && !Object.hasOwn(lab.actions, step.action))
			problems.push(`${at} step ${index}: ${step.action} is not an action of the lab`);
		if (step.op !== "execute") continue;
		const { command } = step;
		const optional = command.kind === "grantRole" ? ["expiresAt"] : [];
		const allowed = new Set(["kind", ...COMMAND_FIELDS[command.kind], ...optional]);
		for (const field of COMMAND_FIELDS[command.kind])
			if (!Object.hasOwn(command, field))
				problems.push(`${at} step ${index}: ${command.kind} needs ${field}`);
		for (const field of Object.keys(command))
			if (!allowed.has(field))
				problems.push(`${at} step ${index}: ${command.kind} does not take ${field}`);
		if (command.invitation !== undefined && !saved.has(command.invitation))
			problems.push(`${at} step ${index}: invitation ${command.invitation} was not saved earlier`);
		if (step.saveInvitationAs !== undefined) {
			if (command.kind !== "issueInvitation" || saved.has(step.saveInvitationAs))
				problems.push(`${at} step ${index}: saveInvitationAs needs a new alias on an issue`);
			saved.add(step.saveInvitationAs);
		}
	}
	return problems;
}

function semanticProblems(
	fixture: AcceptanceFixture,
	capabilities: readonly Capability[],
): string[] {
	const problems: string[] = [];
	const known = new Set(capabilities.map((capability) => capability.id));
	for (const [name, entry] of Object.entries(fixture.policies)) {
		if (!/^[a-z][a-z0-9-]*$/.test(name)) problems.push(`policy ${name}: has an invalid name`);
		if (!("sameAs" in entry)) continue;
		const base = Object.hasOwn(fixture.policies, entry.sameAs)
			? fixture.policies[entry.sameAs]
			: undefined;
		if (base === undefined || "sameAs" in base)
			problems.push(
				`policy ${name}: derives from ${entry.sameAs}, which is not written out in full`,
			);
		else
			for (const type of entry.recursive)
				if (!Object.hasOwn(base.resources, type))
					problems.push(`policy ${name}: ${type} is not a resource type of ${entry.sameAs}`);
	}
	if (problems.length > 0) return problems;
	const lab = fixture.sharingLab;
	if (!Object.hasOwn(fixture.policies, lab.policy))
		problems.push(`sharingLab: unknown policy ${lab.policy}`);
	else if (mentionsRecursive(resolvePolicy(fixture, lab.policy)))
		problems.push("sharingLab: the lab runs on today's Core and needs a non-recursive policy");
	if (parseRef(lab.tenantScope).id !== lab.tenant)
		problems.push("sharingLab: the tenant scope must be the tenant");
	const ids = new Set<string>();
	for (const entry of fixture.cases) {
		const at = `case ${entry.id}`;
		if (ids.has(entry.id)) problems.push(`${at}: duplicate case id`);
		ids.add(entry.id);
		if (new Set(entry.requires).size !== entry.requires.length)
			problems.push(`${at}: repeats a required capability`);
		for (const id of entry.requires)
			if (!known.has(id)) problems.push(`${at}: unknown capability ${id}`);
		if (entry.kind === "sharing") {
			problems.push(...sharingProblems(entry, lab, at));
			continue;
		}
		let policy: FixturePolicy;
		if (entry.kind === "policy") policy = entry.policy;
		else if (Object.hasOwn(fixture.policies, entry.policy))
			policy = resolvePolicy(fixture, entry.policy);
		else {
			problems.push(`${at}: unknown policy ${entry.policy}`);
			continue;
		}
		// A case is tied to the Core extension exactly when its policy spells `recursive`.
		const needsExtension = entry.requires.includes(RECURSIVE_ANCESTRY);
		if (mentionsRecursive(policy) && !needsExtension)
			problems.push(`${at}: a policy that mentions recursive must require ${RECURSIVE_ANCESTRY}`);
		if (!mentionsRecursive(policy) && needsExtension)
			problems.push(
				`${at}: requires ${RECURSIVE_ANCESTRY} but its policy never mentions recursive`,
			);
		if (entry.kind === "decision" || entry.kind === "preflight") {
			const expanded = expandAssignments(entry.assignments);
			if (expanded.length > BOUNDS.expandedAssignments)
				problems.push(`${at}: expands to more than ${BOUNDS.expandedAssignments} assignments`);
			for (const assignment of expanded)
				if (!Object.hasOwn(policy.roles, assignment.role))
					problems.push(`${at}: assignment names unknown role ${assignment.role}`);
		}
		if (entry.kind === "decision")
			for (const [index, check] of entry.checks.entries())
				if ("unavailable" in check.expected && check.principals !== undefined)
					problems.push(`${at} check ${index}: a refused resolution has no principals to state`);
		if (entry.kind === "preflight") {
			const universe = new Set(entry.universe.map((subject) => subject.subject));
			for (const subject of entry.expected.widened)
				if (!universe.has(subject))
					problems.push(`${at}: widened subject ${subject} is not in the named universe`);
			for (const subject of entry.outsideUniverse)
				if (universe.has(subject.subject))
					problems.push(`${at}: ${subject.subject} is both inside and outside the universe`);
		}
	}
	return problems;
}

/** Validate a parsed fixture document; throws `AcceptanceFixtureError` listing every problem. */
export function loadAcceptanceFixture(
	document: unknown,
	capabilities: readonly Capability[] = CAPABILITIES,
): AcceptanceFixture {
	const schemaProblems = validateJsonSchema(ACCEPTANCE_SCHEMA, document);
	if (schemaProblems.length > 0)
		throw new AcceptanceFixtureError([...schemaProblems, ...caseDiagnostics(document)]);
	const bounds: string[] = [];
	boundProblems(document, "", bounds);
	if (bounds.length > 0) throw new AcceptanceFixtureError(bounds);
	const fixture = document as AcceptanceFixture;
	const problems = semanticProblems(fixture, capabilities);
	if (problems.length > 0) throw new AcceptanceFixtureError(problems);
	return fixture;
}

export function readAcceptanceFixture(): AcceptanceFixture {
	return loadAcceptanceFixture(JSON.parse(readFileSync(ACCEPTANCE_PATH, "utf8")));
}

export interface AcceptanceReport {
	/** Cases this runner proves. Empty requirements count as local. */
	readonly local: readonly string[];
	/** Cases whose remaining requirements are delegated to owner tests. This runner does not prove them. */
	readonly delegated: readonly string[];
	/** Cases that still need an unimplemented capability, with those capability ids. */
	readonly pending: readonly { readonly id: string; readonly missing: readonly string[] }[];
}

export function acceptanceReport(
	fixture: AcceptanceFixture,
	capabilities: readonly Capability[] = CAPABILITIES,
): AcceptanceReport {
	const local: string[] = [];
	const delegated: string[] = [];
	const pending: { id: string; missing: string[] }[] = [];
	for (const entry of fixture.cases) {
		const disposition = caseDisposition(entry.requires, capabilities);
		if (disposition === "local") local.push(entry.id);
		else if (disposition === "delegated") delegated.push(entry.id);
		else
			pending.push({
				id: entry.id,
				missing: unimplementedCapabilities(entry.requires, capabilities),
			});
	}
	return { local, delegated, pending };
}
