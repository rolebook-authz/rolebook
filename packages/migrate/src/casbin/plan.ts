import {
	definePolicy,
	type ResourceRef,
	type RolebookPolicy,
	type RoleDefinition,
} from "@rolebook/core";
import { compareText, policyDigestOf } from "../hash.js";
import type { ImportIssueCode } from "../issues.js";
import {
	dataRecord,
	type ImportPlan,
	MAX_ASSIGNMENTS_PER_SUBJECT,
	MAX_PLANNED_ASSIGNMENTS,
	planRoleTableImport,
	readImportId,
} from "../plan.js";
import { analyzeCasbin } from "./analyze.js";
import { collectRows, splitRow } from "./policy.js";
import { type CasbinFinding, type CasbinReport, type CasbinSource, Findings } from "./report.js";
import { readLines, StepLimit, Steps } from "./text.js";

/** The bounds one plan works within. Input past any of them is refused, never planned in part. */
export const CASBIN_PLAN_LIMITS = Object.freeze({
	/** UTF-16 code units of a user, a domain, or a domain and object encoded together. */
	idLength: 128,
	/** Distinct actions in the `p` rows. */
	actions: 128,
	/** Distinct pairs of an effect and an action in the `p` rows. Each pair is one role. */
	roles: 128,
	/** Assignments of one user in one domain. */
	assignmentsPerUser: MAX_ASSIGNMENTS_PER_SUBJECT,
	/** Assignments in all domains together. */
	assignments: MAX_PLANNED_ASSIGNMENTS,
	/**
	 * UTF-16 code units of the whole result as `JSON.stringify(result, null, 2)`, where every domain
	 * repeats the policy. 64-bit V8's longest string is more than six times this, so the text still
	 * fits in one when a printer writes a character as a six-character escape.
	 */
	jsonLength: 67_108_864,
	/**
	 * One step for each line and CSV field, then for each identity a user reaches, and each role link
	 * and `p` row read from it.
	 */
	steps: 1_000_000,
	/** Issues one refusal holds. */
	issues: 128,
});

/** Every code a plan can be refused with. The codes of `planRoleTableImport` are among them. */
export type CasbinPlanIssueCode =
	| "NOT_RECOGNIZED"
	| "NO_POLICY_ROWS"
	| "UNSUPPORTED_ACTION_NAME"
	| "TOO_MANY_ACTIONS"
	| "TOO_MANY_ROLES"
	| "ID_TOO_LONG"
	| "ENCODED_ID_TOO_LONG"
	| "PLAN_WORK_LIMIT_EXCEEDED"
	| "PLAN_TOO_LARGE"
	| ImportIssueCode;

/** What each code means. The text is fixed, so it never repeats anything from the files. */
export const CASBIN_PLAN_ISSUE_GUIDANCE: Readonly<Record<CasbinPlanIssueCode, string>> =
	Object.freeze({
		NOT_RECOGNIZED:
			"The files do not have the domain role profile. Resolve every finding of the report first.",
		NO_POLICY_ROWS: "The policy has no p rows, so there is nothing to plan. Check the export.",
		UNSUPPORTED_ACTION_NAME:
			"An action, or its name after allow_ or deny_, is not a valid Rolebook policy name.",
		TOO_MANY_ACTIONS: "The p rows have more than 128 distinct actions.",
		TOO_MANY_ROLES: "The p rows have more than 128 distinct pairs of an effect and an action.",
		ID_TOO_LONG:
			"A user or domain is longer than 128 UTF-16 code units. Never truncate it; use a shorter key.",
		ENCODED_ID_TOO_LONG:
			"A domain and object encoded together are longer than 128 UTF-16 code units. Never truncate them; use shorter keys.",
		PLAN_WORK_LIMIT_EXCEEDED: "The plan needs more than 1,000,000 steps.",
		PLAN_TOO_LARGE:
			"The plan would be longer than 67,108,864 UTF-16 code units as indented JSON. Every domain repeats the whole policy.",
		TOO_LARGE: "The plan would hold more than 100,000 assignments.",
		POLICY_REJECTED: "Rolebook refused the planned policy or a user's assignments.",
		ASSIGNMENT_LIMIT:
			"A user would have more than 256 assignments in one domain. The line is the user's first role link there.",
		NAME_COLLISION: "Two different assignments would share a record id.",
		ROW_REJECTED: "Rolebook refused a planned assignment.",
		ROW_NOT_SELF_ONLY: "A planned role would reach more than its own resource.",
	});

/** One reason for a refusal. It names a code and a place, and never repeats text from the files. */
export interface CasbinPlanIssue {
	readonly code: CasbinPlanIssueCode;
	readonly severity: "refused";
	readonly source: CasbinSource;
	/** The 1-based line, when the issue is about one line. */
	readonly line?: number;
	/** The text `CASBIN_PLAN_ISSUE_GUIDANCE` has for the code. */
	readonly guidance: string;
}

export interface CasbinPlanInput {
	/** The text of the Casbin model. */
	readonly model: string;
	/** The text of the policy CSV. */
	readonly policy: string;
	/** Names the import, as for `planRoleTableImport`. */
	readonly importId: string;
	/** The Rolebook resource type for the Casbin objects. */
	readonly resourceType: string;
	/** Parent resource type for the Casbin domain; defaults to `"tenant"`. */
	readonly domainType?: string;
}

/** The assignments of one Casbin domain. */
export interface CasbinTenantPlan {
	readonly domain: string;
	/** Has no assignments when no user of the domain reaches a `p` row. */
	readonly plan: ImportPlan;
}

export interface CasbinPlan {
	readonly version: 1;
	readonly importId: string;
	readonly resourceType: string;
	readonly domainType: string;
	/** The digest of the model text, from the report. */
	readonly modelDigest: string;
	/** The digest of the policy CSV text, from the report. */
	readonly policyDigest: string;
	/** `policyDigestOf` the planned Rolebook policy. */
	readonly rolebookPolicyDigest: string;
	/** The one Rolebook policy every tenant plan shares. */
	readonly policy: RolebookPolicy;
	/** One entry for every domain in a `p` or `g` row, in UTF-16 code unit order. */
	readonly tenants: readonly CasbinTenantPlan[];
}

/** What `planCasbinImport` returns. The result and everything in it is frozen. */
export type CasbinPlanResult =
	| { readonly ok: true; readonly report: CasbinReport; readonly plan: CasbinPlan }
	| {
			readonly ok: false;
			readonly report: CasbinReport;
			readonly issues: readonly CasbinPlanIssue[];
			/** True when there were more than 128 issues. */
			readonly truncated: boolean;
	  };

/** Core's grammar for a policy name, such as a resource type, an action or a role. */
const POLICY_NAME = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;
const UNSAFE_NAMES: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

function isPolicyName(value: unknown): value is string {
	return typeof value === "string" && POLICY_NAME.test(value) && !UNSAFE_NAMES.has(value);
}

const INPUT_KEYS: ReadonlySet<string> = new Set([
	"model",
	"policy",
	"importId",
	"resourceType",
	"domainType",
]);

/** Reads the input once, and throws `TypeError` for anything a caller can only get wrong in code. */
function readInput(input: unknown): Required<CasbinPlanInput> {
	const fields = dataRecord(input, "the Casbin plan input");
	for (const key of fields.keys())
		if (!INPUT_KEYS.has(key)) throw new TypeError("the Casbin plan input has an unknown property");
	const model = fields.get("model");
	const policy = fields.get("policy");
	if (typeof model !== "string" || typeof policy !== "string")
		throw new TypeError("model and policy must be strings");
	const importId = readImportId(fields.get("importId"));
	const resourceType = fields.get("resourceType");
	const rawDomainType = fields.get("domainType");
	const domainType = rawDomainType === undefined ? "tenant" : rawDomainType;
	if (!isPolicyName(resourceType) || !isPolicyName(domainType))
		throw new TypeError(
			"resourceType and domainType must be policy names: a letter, then at most 127 of [A-Za-z0-9._-]",
		);
	if (resourceType === domainType)
		throw new TypeError("resourceType and domainType must be different");
	return { model, policy, importId, resourceType, domainType };
}

/** Collects issues up to the bound. */
class PlanIssues {
	readonly list: CasbinPlanIssue[];
	truncated: boolean;

	constructor() {
		this.list = [];
		this.truncated = false;
	}

	add(code: CasbinPlanIssueCode, source: CasbinSource, line?: number): void {
		if (this.list.length === CASBIN_PLAN_LIMITS.issues) {
			this.truncated = true;
			return;
		}
		this.list.push(
			Object.freeze({
				code,
				severity: "refused",
				source,
				...(line === undefined ? {} : { line }),
				guidance: CASBIN_PLAN_ISSUE_GUIDANCE[code],
			}),
		);
	}
}

/** What one `p` row gives whoever reaches its role: a planned role on one resource. */
interface Grant {
	readonly role: string;
	readonly id: string;
}

/** The rows of one domain. Nothing in it is ever joined with another domain's. */
interface Domain {
	/** The roles each identity is linked to. */
	readonly links: Map<string, string[]>;
	readonly grants: Map<string, Grant[]>;
	/** Each user, with the line of their first role link in the domain. */
	readonly users: Map<string, number>;
}

interface Source {
	readonly domains: ReadonlyMap<string, Domain>;
	readonly actions: ReadonlySet<string>;
	/** The planned roles by name. */
	readonly roles: ReadonlyMap<string, RoleDefinition>;
}

function append<T>(lists: Map<string, T[]>, key: string, value: T): void {
	const list = lists.get(key);
	if (list === undefined) lists.set(key, [value]);
	else list.push(value);
}

/**
 * Reads the rows of a recognized policy again, by domain. The report has proven that every row is
 * a `p` row of five fields or a `g` row of three, that a `p` row names a role, and that a role is
 * never a user. Each name Core could not hold is an issue at the first row that has it.
 */
function readSource(
	policy: string,
	resourceType: string,
	steps: Steps,
	issues: PlanIssues,
): Source {
	const domains = new Map<string, Domain>();
	const actions = new Set<string>();
	const roles = new Map<string, RoleDefinition>();
	const reported = new Set<string>();
	const report = (code: CasbinPlanIssueCode, value: string, line: number) => {
		const key = `${code}\n${value}`;
		if (!reported.has(key)) issues.add(code, "policy", line);
		reported.add(key);
	};
	const checkId = (code: CasbinPlanIssueCode, id: string, line: number) => {
		if (id.length > CASBIN_PLAN_LIMITS.idLength) report(code, id, line);
	};
	const domainOf = (name: string, line: number): Domain => {
		checkId("ID_TOO_LONG", name, line);
		const domain = domains.get(name) ?? { links: new Map(), grants: new Map(), users: new Map() };
		domains.set(name, domain);
		return domain;
	};

	for (const { text, line } of collectRows(readLines(policy, "policy", steps, new Findings()))) {
		const [type, ...values] = splitRow(text, steps) as string[];
		if (type === "g") {
			const [member, role, name] = values as [string, string, string];
			const { links, users } = domainOf(name, line);
			append(links, member, role);
			if (!member.startsWith("user:")) continue;
			checkId("ID_TOO_LONG", member, line);
			if (!users.has(member)) users.set(member, line);
			continue;
		}
		const [subject, name, object, action, eft] = values as [string, string, string, string, string];
		const effect = eft as "allow" | "deny";
		const { grants } = domainOf(name, line);
		const id = JSON.stringify([name, object]);
		checkId("ENCODED_ID_TOO_LONG", id, line);
		const role = `${effect}_${action}`;
		if (!isPolicyName(action) || !isPolicyName(role))
			report("UNSUPPORTED_ACTION_NAME", action, line);
		append(grants, subject, { role, id });
		actions.add(action);
		roles.set(role, {
			scope: resourceType,
			rules: [{ effect, permission: `${resourceType}:${action}` }],
		});
	}
	if (actions.size > CASBIN_PLAN_LIMITS.actions) issues.add("TOO_MANY_ACTIONS", "policy");
	if (roles.size > CASBIN_PLAN_LIMITS.roles) issues.add("TOO_MANY_ROLES", "policy");
	return { domains, actions, roles };
}

/** Core's compiled and frozen policy, or undefined when Core refuses it. Its error names roles. */
export function compilePolicy(policy: RolebookPolicy): RolebookPolicy | undefined {
	try {
		return definePolicy(policy as never) as RolebookPolicy;
	} catch {
		return undefined;
	}
}

function sorted<T>(entries: ReadonlyMap<string, T>): [string, T][] {
	return [...entries].sort(([left], [right]) => compareText(left, right));
}

/** One row for `planRoleTableImport`, and the policy line an issue about it names. */
interface PlannedRow {
	readonly subject: ResourceRef;
	readonly role: string;
	readonly resource: ResourceRef;
	readonly line: number;
}

/**
 * Every distinct grant each user of one domain reaches through that domain's role links, or
 * undefined when there are more than `room`. The report has proven that no chain of links closes a
 * cycle or is longer than the 10 links Casbin's role manager follows, so every role reached here is
 * one Casbin reaches.
 */
function projectDomain(
	{ links, grants, users }: Domain,
	resourceType: string,
	room: number,
	steps: Steps,
): PlannedRow[] | undefined {
	const rows: PlannedRow[] = [];
	for (const [user, line] of sorted(users)) {
		const subject = { type: "user", id: user };
		const planned = new Set<string>();
		// A set also visits what is added while it is walked.
		const reached = new Set([user]);
		for (const identity of reached) {
			steps.spend();
			for (const role of links.get(identity) ?? []) {
				steps.spend();
				reached.add(role);
			}
			for (const { role, id } of grants.get(identity) ?? []) {
				steps.spend();
				// A role name has no colon, so two different grants never share a key.
				const key = `${role}:${id}`;
				if (planned.has(key)) continue;
				if (rows.length === room) return undefined;
				planned.add(key);
				rows.push({ subject, role, resource: { type: resourceType, id }, line });
			}
		}
	}
	return rows;
}

/** The length of `value` as JSON indented by two spaces, where it begins `indent` spaces deep. */
function jsonLength(value: unknown, indent: number): number {
	const text = JSON.stringify(value, null, 2);
	let { length } = text;
	// Text inside a string has its line feeds escaped, so each one here begins an indented line.
	for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) length += indent;
	return length;
}

/**
 * The length one tenant adds to the result's JSON, without its policy: its own text, and the line
 * feed, indentation and comma around it. The assignments are measured one at a time.
 */
function tenantLength({ domain, plan }: CasbinTenantPlan): number {
	const { assignments } = plan;
	let length = jsonLength({ domain, plan: { ...plan, policy: 0, assignments: [] } }, 6) - 1 + 8;
	for (const assignment of assignments) length += jsonLength(assignment, 12) + 14;
	// The last assignment has no comma, and the closing bracket is on a line of its own.
	return assignments.length === 0 ? length : length + 10;
}

/** Plans every domain, or adds the issues that refuse them all. */
function planTenants(
	domains: ReadonlyMap<string, Domain>,
	header: Omit<CasbinPlan, "tenants">,
	report: CasbinReport,
	steps: Steps,
	issues: PlanIssues,
): CasbinTenantPlan[] {
	const { importId, resourceType, policy } = header;
	const tenants: CasbinTenantPlan[] = [];
	// Every tenant repeats the policy, so many domains are refused here, before any is planned.
	let length =
		jsonLength({ ok: true, report, plan: { ...header, tenants: [] } }, 0) +
		4 +
		domains.size * jsonLength(policy, 10);
	if (length > CASBIN_PLAN_LIMITS.jsonLength) {
		issues.add("PLAN_TOO_LARGE", "policy");
		return tenants;
	}
	let room = CASBIN_PLAN_LIMITS.assignments;
	for (const [name, domain] of sorted(domains)) {
		const rows = projectDomain(domain, resourceType, room, steps);
		if (rows === undefined) {
			issues.add("TOO_LARGE", "policy");
			break;
		}
		room -= rows.length;
		const result = planRoleTableImport({
			policy,
			importId,
			rows: rows.map(({ subject, role, resource }) => ({ subject, role, resource })),
		});
		if (result.ok) {
			const tenant = Object.freeze({ domain: name, plan: result.plan });
			length += tenantLength(tenant);
			if (length > CASBIN_PLAN_LIMITS.jsonLength) {
				issues.add("PLAN_TOO_LARGE", "policy");
				break;
			}
			tenants.push(tenant);
		} else {
			for (const { code, line } of result.issues)
				issues.add(code, "policy", line === undefined ? undefined : rows[line - 1]?.line);
			issues.truncated ||= result.truncated;
		}
	}
	return tenants;
}

/** The plan of a recognized model and policy, or undefined when any issue refuses it. */
function project(
	input: Required<CasbinPlanInput>,
	report: CasbinReport,
	issues: PlanIssues,
): CasbinPlan | undefined {
	const { importId, resourceType, domainType } = input;
	const steps = new Steps(CASBIN_PLAN_LIMITS.steps);
	const source = readSource(input.policy, resourceType, steps, issues);
	if (issues.list.length > 0) return undefined;
	const policy = compilePolicy({
		resources: {
			[domainType]: { actions: ["read"] },
			[resourceType]: { parent: domainType, actions: [...source.actions].sort(compareText) },
		},
		roles: Object.fromEntries(sorted(source.roles)),
	});
	if (policy === undefined) issues.add("POLICY_REJECTED", "policy");
	if (policy === undefined) return undefined;
	const header = {
		version: 1 as const,
		importId,
		resourceType,
		domainType,
		modelDigest: report.modelDigest,
		policyDigest: report.policyDigest,
		rolebookPolicyDigest: policyDigestOf(policy),
		policy,
	};
	const tenants = planTenants(source.domains, header, report, steps, issues);
	if (issues.list.length > 0) return undefined;
	return Object.freeze({ ...header, tenants: Object.freeze(tenants) });
}

/**
 * Plans the Rolebook policy and assignments of a Casbin model and policy CSV that `analyzeCasbin`
 * recognizes. Any other input is refused. It reads both only as text and runs no matcher.
 *
 * Role links are resolved inside each domain and never become Rolebook inheritance, because the same
 * role can inherit differently in two domains. A user gets one `self` assignment for each distinct
 * effect, action and object their roles in a domain reach, denies included. The resource id is
 * `JSON.stringify([domain, object])`.
 *
 * It is all or nothing: a refusal carries the report and redacted issues, and no part of a plan. A
 * plan never authorizes a cutover. A malformed argument other than the two texts throws `TypeError`.
 */
export function planCasbinImport(input: CasbinPlanInput): CasbinPlanResult {
	const read = readInput(input);
	const report = analyzeCasbin({ model: read.model, policy: read.policy });
	const issues = new PlanIssues();
	let plan: CasbinPlan | undefined;
	if (report.status !== "recognized") {
		issues.add("NOT_RECOGNIZED", (report.findings[0] as CasbinFinding).source);
		if (report.findings.some(({ code }) => code === "EMPTY_POLICY"))
			issues.add("NO_POLICY_ROWS", "policy");
	} else {
		try {
			plan = project(read, report, issues);
		} catch (error) {
			if (!(error instanceof StepLimit)) throw error;
			issues.add("PLAN_WORK_LIMIT_EXCEEDED", "policy");
		}
	}
	if (plan !== undefined) return Object.freeze({ ok: true, report, plan });
	return Object.freeze({
		ok: false,
		report,
		issues: Object.freeze(issues.list),
		truncated: issues.truncated,
	});
}
