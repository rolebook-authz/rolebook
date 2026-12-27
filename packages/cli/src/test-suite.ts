import type {
	BindInput,
	CheckRequest,
	DecisionCode,
	ResourceRef,
	RolebookPolicy,
	TrustedResource,
} from "@rolebook/core";
import { CliError } from "./io.js";

type Core = typeof import("@rolebook/core");
type Plain = Record<string, unknown>;

export const CORE_FIXTURES_FORMAT = "rolebook-core-fixtures";
export const TEST_SUITE_FORMAT = "rolebook-test-suite";
export const TEST_REPORT_FORMAT = "rolebook-test-report";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_POLICIES = 64;
const MAX_CASES = 1000;
const MAX_CANDIDATES = 256;

/** Every Core decision code, and whether it allows. */
export const DECISION_CODES: Readonly<Record<DecisionCode, boolean>> = Object.freeze({
	ALLOWED: true,
	INVALID_REQUEST: false,
	INVALID_SUBJECT: false,
	INVALID_ASSIGNMENT: false,
	UNKNOWN_ROLE: false,
	RESOURCE_MISMATCH: false,
	EXPLICIT_DENY: false,
	NOT_GRANTED: false,
});

/** Codes that say the input was wrong, not that the policy said no. */
export const STRUCTURAL_CODES: ReadonlySet<string> = new Set([
	"INVALID_REQUEST",
	"INVALID_SUBJECT",
	"INVALID_ASSIGNMENT",
	"UNKNOWN_ROLE",
	"RESOURCE_MISMATCH",
]);

export function isId(value: unknown): value is string {
	return typeof value === "string" && ID.test(value);
}

export function isPlain(value: unknown): value is Plain {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

export function isDecisionPair(allowed: unknown, code: unknown): code is DecisionCode {
	return (
		typeof allowed === "boolean" &&
		typeof code === "string" &&
		Object.hasOwn(DECISION_CODES, code) &&
		DECISION_CODES[code as DecisionCode] === allowed
	);
}

function exactKeys(value: Plain, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && own.every((key) => keys.includes(key));
}

function onlyKeys(value: Plain, keys: readonly string[]): boolean {
	return Object.keys(value).every((key) => keys.includes(key));
}

/** A refused suite: exit 2, naming the case when one is at fault. */
export function suiteError(message: string, caseId?: string): CliError {
	return new CliError("SUITE_INVALID", caseId === undefined ? message : `${caseId}: ${message}`);
}

export interface DecisionExpectation {
	readonly allowed: boolean;
	readonly code?: DecisionCode;
	readonly matchedRole?: string;
}

export interface DecisionCase {
	readonly kind: "decision";
	readonly id: string;
	readonly policyId: string;
	readonly binding: BindInput;
	readonly resource: TrustedResource;
	readonly request: Plain;
	readonly expect: DecisionExpectation;
	/** Core fixtures compare every code as data; test suites refuse an unexpected structural code. */
	readonly structuralIsError: boolean;
}

export interface ListCase {
	readonly kind: "list";
	readonly id: string;
	readonly policyId: string;
	readonly binding: BindInput;
	readonly permission: unknown;
	readonly field?: unknown;
	readonly candidates: readonly { readonly id: string; readonly resource: TrustedResource }[];
	readonly allowedIds: readonly string[];
}

export interface PreparedSuite {
	readonly format: string;
	readonly suiteId: string;
	readonly policies: ReadonlyMap<string, RolebookPolicy>;
	readonly cases: readonly (DecisionCase | ListCase)[];
}

function versionIsOne(root: Plain, versionToken: string | undefined): void {
	if (
		typeof root.version !== "number" ||
		versionToken === undefined ||
		!/^-?(?:0|[1-9][0-9]*)$/.test(versionToken)
	) {
		throw suiteError("version must be a whole number");
	}
	if (root.version !== 1) throw suiteError(`version ${root.version} is not supported; use 1`);
}

function resourceOf(core: Core, value: unknown, caseId: string): TrustedResource {
	if (
		!isPlain(value) ||
		!Object.hasOwn(value, "ref") ||
		!Object.hasOwn(value, "ancestors") ||
		!onlyKeys(value, ["ref", "ancestors", "attributes"]) ||
		(Object.hasOwn(value, "attributes") && !isPlain(value.attributes))
	) {
		throw suiteError("resource needs ref and ancestors, and optional plain attributes", caseId);
	}
	try {
		return Object.hasOwn(value, "attributes")
			? core.trustedResource(
					value.ref as ResourceRef,
					value.ancestors as readonly ResourceRef[],
					value.attributes as Plain,
				)
			: core.trustedResource(value.ref as ResourceRef, value.ancestors as readonly ResourceRef[]);
	} catch {
		throw suiteError("resource is not a valid resource", caseId);
	}
}

function definePolicies(core: Core, entries: readonly Plain[], into: Map<string, RolebookPolicy>) {
	for (const entry of entries) {
		const id = entry.id as string;
		if (!exactKeys(entry, ["id", "policy"]) || !isPlain(entry.policy)) {
			throw suiteError(`policy ${id} needs exactly id and a policy object`);
		}
		try {
			into.set(id, core.definePolicy(entry.policy as never));
		} catch {
			throw suiteError(`policy ${id} is not a valid policy`);
		}
	}
}

/** Pass 1: each entry is an object with a well-formed id no earlier entry used. */
function checkIds(entries: readonly unknown[], seen: Set<string>, what: string): Plain[] {
	for (const entry of entries) {
		if (!isPlain(entry) || !isId(entry.id) || seen.has(entry.id)) {
			throw suiteError(`every ${what} needs a unique id of 1 to 64 letters, digits, _ or -`);
		}
		seen.add(entry.id);
	}
	return entries as Plain[];
}

function arrayOf(root: Plain, key: string, min: number, max: number): readonly unknown[] {
	const value = root[key];
	if (!Array.isArray(value) || value.length < min || value.length > max) {
		throw suiteError(`${key} must be a list of ${min} to ${max} entries`);
	}
	return value;
}

/**
 * The frozen Core fixture format, checked exactly as the Sharing test kit checks it: the same keys,
 * the same two passes, the same order of policy and resource construction.
 */
export function prepareCoreFixtures(
	core: Core,
	root: Plain,
	versionToken: string | undefined,
): PreparedSuite {
	if (!exactKeys(root, ["format", "version", "suiteId", "policies", "cases"])) {
		throw suiteError(
			"a core fixture suite has exactly format, version, suiteId, policies and cases",
		);
	}
	versionIsOne(root, versionToken);
	if (!isId(root.suiteId)) throw suiteError("suiteId must be 1 to 64 letters, digits, _ or -");
	const policyIds = new Set<string>();
	const policyEntries = checkIds(arrayOf(root, "policies", 1, MAX_POLICIES), policyIds, "policy");
	const caseEntries = checkIds(arrayOf(root, "cases", 1, MAX_CASES), new Set(), "case");
	const drafts: { entry: Plain; expect: DecisionExpectation }[] = [];
	for (const entry of caseEntries) {
		const id = entry.id as string;
		if (typeof entry.policyId !== "string" || !policyIds.has(entry.policyId)) {
			throw suiteError("policyId names no policy", id);
		}
		if (!isPlain(entry.binding)) throw suiteError("binding must be an object", id);
		const request = entry.request;
		if (!isPlain(request) || Object.hasOwn(request, "resource")) {
			throw suiteError("request must be an object without resource", id);
		}
		const expect = entry.expect;
		if (!isPlain(expect) || !exactKeys(expect, ["allowed", "code"])) {
			throw suiteError("expect needs exactly allowed and code", id);
		}
		if (!isDecisionPair(expect.allowed, expect.code)) {
			throw suiteError("expect.allowed and expect.code do not agree", id);
		}
		if (!exactKeys(entry, ["id", "policyId", "binding", "resource", "request", "expect"])) {
			throw suiteError(
				"a case has exactly id, policyId, binding, resource, request and expect",
				id,
			);
		}
		drafts.push({ entry, expect: { allowed: expect.allowed as boolean, code: expect.code } });
	}
	const policies = new Map<string, RolebookPolicy>();
	definePolicies(core, policyEntries, policies);
	const cases = drafts.map(({ entry, expect }): DecisionCase => ({
		kind: "decision",
		id: entry.id as string,
		policyId: entry.policyId as string,
		binding: entry.binding as unknown as BindInput,
		resource: resourceOf(core, entry.resource, entry.id as string),
		request: entry.request as Plain,
		expect,
		structuralIsError: false,
	}));
	return { format: CORE_FIXTURES_FORMAT, suiteId: root.suiteId, policies, cases };
}

const SUITE_KEYS = [
	"format",
	"version",
	"suiteId",
	"policies",
	"resources",
	"bindings",
	"cases",
	"listCases",
];

function mapOf(root: Plain, key: string): Plain {
	if (!Object.hasOwn(root, key)) return {};
	const value = root[key];
	if (!isPlain(value) || Object.keys(value).length > MAX_CASES) {
		throw suiteError(`${key} must be an object of at most ${MAX_CASES} named entries`);
	}
	for (const name of Object.keys(value)) {
		if (!isId(name)) throw suiteError(`${key} name ${JSON.stringify(name)} is not a valid id`);
	}
	return value;
}

/** The binding of a case: inline, or a reference into `bindings`, never both. */
function bindingOf(entry: Plain, bindings: Plain, id: string): BindInput {
	const inline = Object.hasOwn(entry, "binding");
	if (inline === Object.hasOwn(entry, "bindingRef")) {
		throw suiteError("give exactly one of binding and bindingRef", id);
	}
	const binding = inline ? entry.binding : bindings[entry.bindingRef as string];
	if (
		!inline &&
		(typeof entry.bindingRef !== "string" || !Object.hasOwn(bindings, entry.bindingRef))
	) {
		throw suiteError("bindingRef names no binding", id);
	}
	if (!isPlain(binding)) throw suiteError("binding must be an object", id);
	return binding as unknown as BindInput;
}

function resourceFor(
	core: Core,
	entry: Plain,
	resources: ReadonlyMap<string, TrustedResource>,
	id: string,
): TrustedResource {
	const inline = Object.hasOwn(entry, "resource");
	if (inline === Object.hasOwn(entry, "resourceRef")) {
		throw suiteError("give exactly one of resource and resourceRef", id);
	}
	if (inline) return resourceOf(core, entry.resource, id);
	const named = resources.get(entry.resourceRef as string);
	if (named === undefined) throw suiteError("resourceRef names no resource", id);
	return named;
}

function policyFor(
	entry: Plain,
	policies: ReadonlyMap<string, RolebookPolicy>,
	id: string,
): string {
	if (!Object.hasOwn(entry, "policyId")) {
		if (policies.size !== 1)
			throw suiteError("policyId is required when there are several policies", id);
		return [...policies.keys()][0] as string;
	}
	if (typeof entry.policyId !== "string" || !policies.has(entry.policyId)) {
		throw suiteError("policyId names no policy", id);
	}
	return entry.policyId;
}

function decisionCase(core: Core, entry: Plain, context: SuiteContext): DecisionCase {
	const id = entry.id as string;
	if (
		!onlyKeys(entry, [
			"id",
			"policyId",
			"binding",
			"bindingRef",
			"resource",
			"resourceRef",
			"request",
			"expect",
		])
	) {
		throw suiteError("a case has an unknown field", id);
	}
	const policyId = policyFor(entry, context.policies, id);
	const binding = bindingOf(entry, context.bindings, id);
	const resource = resourceFor(core, entry, context.resources, id);
	const request = entry.request;
	if (
		!isPlain(request) ||
		!Object.hasOwn(request, "permission") ||
		!onlyKeys(request, ["permission", "field"])
	) {
		throw suiteError("request needs permission and an optional field, nothing else", id);
	}
	const expect = entry.expect;
	if (
		!isPlain(expect) ||
		typeof expect.allowed !== "boolean" ||
		!onlyKeys(expect, ["allowed", "code", "matchedRole"])
	) {
		throw suiteError("expect needs allowed, and optional code and matchedRole", id);
	}
	if (Object.hasOwn(expect, "code") && !isDecisionPair(expect.allowed, expect.code)) {
		throw suiteError("expect.allowed and expect.code do not agree", id);
	}
	if (Object.hasOwn(expect, "matchedRole")) {
		if (typeof expect.matchedRole !== "string")
			throw suiteError("expect.matchedRole must be a role name", id);
		if (!expect.allowed && expect.code !== "EXPLICIT_DENY") {
			throw suiteError("expect.matchedRole needs allowed true, or code EXPLICIT_DENY", id);
		}
	}
	return {
		kind: "decision",
		id,
		policyId,
		binding,
		resource,
		request,
		expect: expect as unknown as DecisionExpectation,
		structuralIsError: true,
	};
}

function listCase(core: Core, entry: Plain, context: SuiteContext): ListCase {
	const id = entry.id as string;
	if (
		!onlyKeys(entry, [
			"id",
			"policyId",
			"binding",
			"bindingRef",
			"permission",
			"field",
			"candidates",
			"expect",
		]) ||
		!Object.hasOwn(entry, "permission")
	) {
		throw suiteError("a list case needs permission and candidates, and has no unknown field", id);
	}
	const policyId = policyFor(entry, context.policies, id);
	const binding = bindingOf(entry, context.bindings, id);
	const raw = entry.candidates;
	if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_CANDIDATES) {
		throw suiteError(`candidates must be a list of 1 to ${MAX_CANDIDATES} entries`, id);
	}
	const seen = new Set<string>();
	const candidates = raw.map((candidate: unknown) => {
		if (!isPlain(candidate) || !isId(candidate.id) || seen.has(candidate.id)) {
			throw suiteError("every candidate needs a unique id of 1 to 64 letters, digits, _ or -", id);
		}
		seen.add(candidate.id);
		if (!onlyKeys(candidate, ["id", "resource", "resourceRef"])) {
			throw suiteError(`candidate ${candidate.id} has an unknown field`, id);
		}
		return { id: candidate.id, resource: resourceFor(core, candidate, context.resources, id) };
	});
	const expect = entry.expect;
	if (
		!isPlain(expect) ||
		!Object.hasOwn(expect, "allowedIds") ||
		!onlyKeys(expect, ["allowedIds", "deniedIds"])
	) {
		throw suiteError("expect needs allowedIds, and optional deniedIds", id);
	}
	const allowedIds = idList(expect.allowedIds, seen, "allowedIds", id);
	const deniedIds = Object.hasOwn(expect, "deniedIds")
		? idList(expect.deniedIds, seen, "deniedIds", id)
		: [];
	if (deniedIds.some((candidate) => allowedIds.includes(candidate))) {
		throw suiteError("a candidate is in both allowedIds and deniedIds", id);
	}
	return {
		kind: "list",
		id,
		policyId,
		binding,
		permission: entry.permission,
		...(Object.hasOwn(entry, "field") ? { field: entry.field } : {}),
		candidates,
		allowedIds,
	};
}

function idList(
	value: unknown,
	candidates: ReadonlySet<string>,
	key: string,
	id: string,
): string[] {
	if (
		!Array.isArray(value) ||
		!value.every((item) => typeof item === "string" && candidates.has(item)) ||
		new Set(value).size !== value.length
	) {
		throw suiteError(`expect.${key} must list candidate ids, each once`, id);
	}
	return value as string[];
}

interface SuiteContext {
	readonly policies: ReadonlyMap<string, RolebookPolicy>;
	readonly bindings: Plain;
	readonly resources: ReadonlyMap<string, TrustedResource>;
}

/** A developer suite whose envelope, version and ids passed, before anything was defined. */
export interface CheckedTestSuite {
	readonly suiteId: string;
	readonly policyEntries: readonly Plain[];
	readonly caseEntries: readonly Plain[];
	readonly listEntries: readonly Plain[];
	readonly resourceSpecs: Plain;
	readonly bindings: Plain;
}

/** An optional list: absent is empty, and an empty list is allowed. Its length is bounded only by the file. */
function optionalList(
	root: Plain,
	key: string,
	max = Number.POSITIVE_INFINITY,
): readonly unknown[] {
	if (!Object.hasOwn(root, key)) return [];
	const value = root[key];
	if (!Array.isArray(value) || value.length > max) {
		throw suiteError(
			max === Number.POSITIVE_INFINITY
				? `${key} must be a list`
				: `${key} must be a list of at most ${max} entries`,
		);
	}
	return value;
}

/**
 * Pass 1 of the developer suite format, run before any policy is loaded or defined: the envelope,
 * the version, every id's syntax and uniqueness, and whether an inline policy takes the name
 * `"default"` that `--policy` would register. A suite this refuses never loads `--policy`.
 */
export function checkTestSuite(
	root: Plain,
	versionToken: string | undefined,
	hasExternal: boolean,
): CheckedTestSuite {
	if (!onlyKeys(root, SUITE_KEYS) || !Object.hasOwn(root, "suiteId")) {
		throw suiteError(`a test suite has suiteId, and only ${SUITE_KEYS.join(", ")}`);
	}
	versionIsOne(root, versionToken);
	if (!isId(root.suiteId)) throw suiteError("suiteId must be 1 to 64 letters, digits, _ or -");
	const policyIds = new Set<string>();
	const policyEntries = checkIds(optionalList(root, "policies", MAX_POLICIES), policyIds, "policy");
	const ids = new Set<string>();
	const caseEntries = checkIds(optionalList(root, "cases"), ids, "case");
	const listEntries = checkIds(optionalList(root, "listCases"), ids, "case");
	if (caseEntries.length + listEntries.length === 0) {
		throw suiteError("a test suite needs at least one case or list case");
	}
	if (hasExternal && policyIds.has("default")) {
		throw suiteError('the suite defines a policy "default", which --policy also names');
	}
	if (!hasExternal && policyEntries.length === 0) {
		throw suiteError("the suite has no policy; add policies or pass --policy");
	}
	return {
		suiteId: root.suiteId,
		policyEntries,
		caseEntries,
		listEntries,
		resourceSpecs: mapOf(root, "resources"),
		bindings: mapOf(root, "bindings"),
	};
}

/**
 * The developer suite format, after {@link checkTestSuite}: policies, named resources and cases
 * follow in that order.
 */
export function prepareTestSuite(
	core: Core,
	checked: CheckedTestSuite,
	external: RolebookPolicy | undefined,
): PreparedSuite {
	const policies = new Map<string, RolebookPolicy>();
	if (external !== undefined) policies.set("default", external);
	definePolicies(core, checked.policyEntries, policies);
	const resources = new Map<string, TrustedResource>();
	for (const [name, spec] of Object.entries(checked.resourceSpecs)) {
		resources.set(name, resourceOf(core, spec, `resource ${name}`));
	}
	const context: SuiteContext = { policies, bindings: checked.bindings, resources };
	return {
		format: TEST_SUITE_FORMAT,
		suiteId: checked.suiteId,
		policies,
		cases: [
			...checked.caseEntries.map((entry) => decisionCase(core, entry, context)),
			...checked.listEntries.map((entry) => listCase(core, entry, context)),
		],
	};
}

export interface CaseResult {
	readonly id: string;
	readonly kind: "decision" | "list";
	readonly status: "passed" | "failed";
	readonly expected: unknown;
	readonly actual: unknown;
}

export interface SuiteReport {
	readonly format: typeof TEST_REPORT_FORMAT;
	readonly version: 1;
	readonly suiteFormat: string;
	readonly suiteId: string;
	readonly status: "passed" | "failed";
	readonly counts: { readonly total: number; readonly passed: number; readonly failed: number };
	readonly cases: readonly CaseResult[];
}

interface Decision {
	readonly allowed: boolean;
	readonly code: DecisionCode;
	readonly role: string | undefined;
}

type Checker = (request: Plain, resource: TrustedResource, id: string) => Decision;

/**
 * Core checks through the public API, for one case. The first check creates and binds the
 * authorizer, and the case's later checks reuse it; a checker is never shared between cases. Any
 * internal fault Core reports, any throw, and any answer that is not a well-formed decision ends
 * the run: a suite cannot expect its way past one.
 */
function checkerFor(core: Core, policy: RolebookPolicy, binding: BindInput): Checker {
	// Never reset: a fault reported while creating, binding or checking fails that check.
	let fault = false;
	let bound: { check(request: CheckRequest): unknown } | undefined;
	return (request, resource, id) => {
		let raw: unknown;
		try {
			if (bound === undefined) {
				const authorizer = core.createAuthorizer(policy, {
					onInternalError: () => {
						fault = true;
					},
				});
				if (!fault) bound = authorizer.bind(binding);
			}
			const full: Plain = {};
			for (const [key, value] of [...Object.entries(request), ["resource", resource] as const]) {
				Object.defineProperty(full, key, {
					value,
					writable: true,
					enumerable: true,
					configurable: true,
				});
			}
			if (!fault) raw = bound?.check(full as unknown as CheckRequest);
		} catch {
			fault = true;
		}
		const decision = raw as
			| { allowed?: unknown; code?: unknown; matched?: { role?: unknown } }
			| undefined;
		if (fault || decision === undefined || !isDecisionPair(decision.allowed, decision.code)) {
			throw new CliError(
				"CORE_INTERNAL",
				`${id}: Core reported an internal error; no result is trusted`,
			);
		}
		const role = decision.matched?.role;
		return {
			allowed: decision.allowed as boolean,
			code: decision.code,
			role: typeof role === "string" ? role : undefined,
		};
	};
}

function structural(code: DecisionCode, id: string): CliError {
	return new CliError(
		"STRUCTURAL_ERROR",
		`${id}: Core refused the input as ${code}; fix the case, or expect that code`,
	);
}

function runDecision(core: Core, suite: PreparedSuite, testCase: DecisionCase): CaseResult {
	const policy = suite.policies.get(testCase.policyId) as RolebookPolicy;
	const check = checkerFor(core, policy, testCase.binding);
	const actual = check(testCase.request, testCase.resource, testCase.id);
	const expect = testCase.expect;
	if (
		testCase.structuralIsError &&
		STRUCTURAL_CODES.has(actual.code) &&
		expect.code !== actual.code
	) {
		throw structural(actual.code, testCase.id);
	}
	const passed =
		actual.allowed === expect.allowed &&
		(expect.code === undefined || expect.code === actual.code) &&
		(expect.matchedRole === undefined || expect.matchedRole === actual.role);
	return {
		id: testCase.id,
		kind: "decision",
		status: passed ? "passed" : "failed",
		expected: expect,
		actual: {
			allowed: actual.allowed,
			code: actual.code,
			...(actual.role === undefined ? {} : { matchedRole: actual.role }),
		},
	};
}

function runList(core: Core, suite: PreparedSuite, testCase: ListCase): CaseResult {
	const policy = suite.policies.get(testCase.policyId) as RolebookPolicy;
	const request: Plain = {
		permission: testCase.permission,
		...(Object.hasOwn(testCase, "field") ? { field: testCase.field } : {}),
	};
	const check = checkerFor(core, policy, testCase.binding);
	const allowedIds: string[] = [];
	for (const candidate of testCase.candidates) {
		const id = `${testCase.id}/${candidate.id}`;
		const decision = check(request, candidate.resource, id);
		if (STRUCTURAL_CODES.has(decision.code)) throw structural(decision.code, id);
		if (decision.allowed) allowedIds.push(candidate.id);
	}
	const expected = new Set(testCase.allowedIds);
	const passed = allowedIds.length === expected.size && allowedIds.every((id) => expected.has(id));
	return {
		id: testCase.id,
		kind: "list",
		status: passed ? "passed" : "failed",
		expected: { allowedIds: [...testCase.allowedIds].sort() },
		actual: { allowedIds: allowedIds.sort() },
	};
}

/** Runs every case in order. A structural or internal failure throws and ends the run. */
export function runSuite(core: Core, suite: PreparedSuite): SuiteReport {
	const cases = suite.cases.map((testCase) =>
		testCase.kind === "decision"
			? runDecision(core, suite, testCase)
			: runList(core, suite, testCase),
	);
	const failed = cases.filter((result) => result.status === "failed").length;
	return {
		format: TEST_REPORT_FORMAT,
		version: 1,
		suiteFormat: suite.format,
		suiteId: suite.suiteId,
		status: failed === 0 ? "passed" : "failed",
		counts: { total: cases.length, passed: cases.length - failed, failed },
		cases,
	};
}
