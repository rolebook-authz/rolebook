import {
	balanced,
	classifyEffect,
	inspectMatcher,
	matchesShape,
	type Shape,
	tokenize,
} from "./matcher.js";
import type { CasbinFindingCode, CasbinProfile, Findings } from "./report.js";
import type { Steps } from "./text.js";

/** The definition letter each section holds. The constraint section is reported and not read. */
const SECTIONS: ReadonlyMap<string, string> = new Map([
	["request_definition", "r"],
	["policy_definition", "p"],
	["role_definition", "g"],
	["policy_effect", "e"],
	["matchers", "m"],
	["constraint_definition", "c"],
]);

interface Definition {
	readonly value: string;
	readonly line: number;
}

/** What the policy rows are read against. */
export interface RecordTypes {
	/** The field names of each `p` type. */
	readonly policy: ReadonlyMap<string, readonly string[]>;
	/** The field count of each `g` type, or undefined when its definition is unsupported. */
	readonly roles: ReadonlyMap<string, number | undefined>;
}

export interface ModelAnalysis {
	readonly profile: CasbinProfile;
	/** Absent when the model could not be read, so rows can be checked only as CSV. */
	readonly types?: RecordTypes;
}

/** Reads the sections and definitions. Returns undefined when any line could not be read. */
function parseModel(
	lines: readonly string[],
	steps: Steps,
	findings: Findings,
): Map<string, Definition> | undefined {
	const definitions = new Map<string, Definition>();
	const seen = new Set<string>();
	/** The current section's letter: undefined before the first header, "" when it is not read. */
	let letter: string | undefined;
	let pending: Definition | undefined;
	let readable = true;
	const refuse = (code: CasbinFindingCode, line: number) => {
		readable = false;
		findings.add(code, "model", line);
	};
	const define = ({ value: text, line }: Definition) => {
		const equals = text.indexOf("=");
		const name = text.slice(0, Math.max(equals, 0)).trim();
		const value = text.slice(equals + 1).trim();
		if (letter === undefined || name === "" || value === "") refuse("MALFORMED_MODEL", line);
		else if (letter === "") return;
		else if (!/^\w\d*$/.test(name) || !name.startsWith(letter)) refuse("UNKNOWN_DEFINITION", line);
		else if (definitions.has(name)) refuse("DUPLICATE_DEFINITION", line);
		else {
			definitions.set(name, { value, line });
			if (name !== letter && letter !== "c") findings.add("MULTIPLE_DEFINITIONS", "model", line);
		}
	};
	for (const [index, raw] of lines.entries()) {
		steps.spend();
		const line = index + 1;
		let text = raw.trim();
		const comment = text.search(/[#;]/);
		if (comment > 0) {
			findings.add("INLINE_COMMENT", "model", line);
			text = text.slice(0, comment).trim();
		}
		const skipped = text === "" || comment === 0;
		const header = text.startsWith("[");
		if (pending !== undefined && (skipped || header)) {
			// A continued definition must go on in the next line.
			refuse("MALFORMED_MODEL", pending.line);
			pending = undefined;
		}
		if (skipped) continue;
		if (header) {
			const name = /^\[(\w+)\]$/.exec(text)?.[1];
			letter = "";
			if (name === undefined) refuse("MALFORMED_MODEL", line);
			else if (!SECTIONS.has(name)) refuse("UNKNOWN_SECTION", line);
			else if (seen.has(name)) refuse("DUPLICATE_SECTION", line);
			else {
				seen.add(name);
				letter = SECTIONS.get(name);
				if (letter === "c") findings.add("CONSTRAINT_DEFINITION", "model", line);
			}
			continue;
		}
		// Joined with a space, so a name split over two lines is never read as one name.
		const joined: Definition =
			pending === undefined
				? { value: text, line }
				: { value: `${pending.value} ${text}`, line: pending.line };
		if (text.endsWith("\\")) pending = { value: joined.value.slice(0, -1), line: joined.line };
		else {
			pending = undefined;
			define(joined);
		}
	}
	if (pending !== undefined) refuse("MALFORMED_MODEL", pending.line);
	for (const required of ["r", "p", "e", "m"]) {
		if (definitions.has(required)) continue;
		readable = false;
		findings.add("MISSING_DEFINITION", "model");
	}
	return readable ? definitions : undefined;
}

/** The distinct names of a request or policy definition, or undefined when it is malformed. */
function fieldNames(value: string): string[] | undefined {
	const names = value.split(",").map((name) => name.trim());
	return names.every((name) => /^[A-Za-z_]\w*$/.test(name)) && new Set(names).size === names.length
		? names
		: undefined;
}

const DOMAIN_REQUEST = "sub,dom,obj,act";
const DOMAIN_POLICY = "sub,dom,obj,act,eft";
const PLAIN_REQUEST = "sub,obj,act";
const PLAIN_POLICIES: ReadonlySet<string> = new Set(["sub,obj,act", "sub,obj,act,eft"]);

/** Reads and classifies a model. Its matcher and effect are compared as tokens, never evaluated. */
export function analyzeModel(
	lines: readonly string[],
	steps: Steps,
	findings: Findings,
): ModelAnalysis {
	const definitions = parseModel(lines, steps, findings);
	if (definitions === undefined) return { profile: "unrecognized" };

	const fields = new Map<string, readonly string[]>();
	const roles = new Map<string, number | undefined>();
	let readable = true;
	for (const [name, { value, line }] of definitions) {
		if (/^[rp]/.test(name)) {
			const names = fieldNames(value);
			if (names !== undefined) {
				fields.set(name, names);
				continue;
			}
		} else if (!name.startsWith("g")) continue;
		else if (/^_(?:\s*,\s*_)+$/.test(value)) {
			roles.set(name, value.split(",").length);
			continue;
		} else if (/^[_,()\s]+$/.test(value)) {
			roles.set(name, undefined);
			continue;
		}
		readable = false;
		findings.add("MALFORMED_MODEL", "model", line);
	}
	if (!readable) return { profile: "unrecognized" };

	const definition = (name: string) => definitions.get(name) as Definition;
	const request = fields.get("r")?.join();
	const policy = fields.get("p")?.join() as string;
	const roleFields = roles.get("g");
	let shape: Shape | undefined;
	if (request === DOMAIN_REQUEST && policy === DOMAIN_POLICY && roleFields === 3)
		shape = "domain_rbac";
	else if (request === PLAIN_REQUEST && PLAIN_POLICIES.has(policy) && !roles.has("g")) {
		shape = "acl";
		findings.add("NON_DOMAIN_ACL", "model", definition("r").line);
	} else if (request === PLAIN_REQUEST && PLAIN_POLICIES.has(policy) && roleFields === 2) {
		shape = "rbac";
		findings.add("NON_DOMAIN_RBAC", "model", definition("r").line);
	} else {
		if (request !== DOMAIN_REQUEST)
			findings.add("UNSUPPORTED_REQUEST_DEFINITION", "model", definition("r").line);
		if (policy !== DOMAIN_POLICY)
			findings.add("UNSUPPORTED_POLICY_DEFINITION", "model", definition("p").line);
		if (roleFields !== 3)
			findings.add("UNSUPPORTED_ROLE_DEFINITION", "model", definitions.get("g")?.line);
	}

	const effect = definition("e");
	const effectCode = classifyEffect(effect.value, steps);
	if (effectCode !== undefined) findings.add(effectCode, "model", effect.line);

	const types: RecordTypes = {
		policy: new Map([...fields].filter(([name]) => name.startsWith("p"))),
		roles,
	};
	return { profile: analyzeMatcher(definition("m"), shape, types, steps, findings), types };
}

function analyzeMatcher(
	{ value, line }: Definition,
	shape: Shape | undefined,
	{ roles }: RecordTypes,
	steps: Steps,
	findings: Findings,
): CasbinProfile {
	const tokens = tokenize(value, steps);
	if (tokens === undefined || !balanced(tokens)) {
		findings.add("MALFORMED_MATCHER", "model", line);
		return "unrecognized";
	}
	if (shape !== undefined && matchesShape(tokens, shape)) return shape;
	const codes = inspectMatcher(tokens, new Set(roles.keys()));
	for (const code of codes) findings.add(code, "model", line);
	if (shape !== undefined && codes.size === 0) findings.add("UNRECOGNIZED_MATCHER", "model", line);
	return codes.has("MATCHER_ATTRIBUTE") ||
		codes.has("MATCHER_COMPARISON") ||
		codes.has("MATCHER_RULE_EXPRESSION")
		? "abac"
		: "unrecognized";
}
