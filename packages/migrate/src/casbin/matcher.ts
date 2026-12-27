import type { CasbinFindingCode } from "./report.js";
import type { Steps } from "./text.js";

/** Names with their attribute path, numbers, quoted strings, then operators and punctuation. */
const TOKEN =
	/\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\d+(?:\.\d+)?|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|[=!]==?|[<>]=?|[=!]~|&&|\|\||[-+*/%!(),?:[\]])/y;

/** The tokens of an expression, or undefined when any part of it is outside the token grammar. */
export function tokenize(expression: string, steps: Steps): string[] | undefined {
	const tokens: string[] = [];
	TOKEN.lastIndex = 0;
	while (TOKEN.lastIndex < expression.length) {
		steps.spend();
		const match = TOKEN.exec(expression);
		if (match === null) return undefined;
		tokens.push(match[1] as string);
	}
	return tokens;
}

const CLOSING: ReadonlyMap<string, string> = new Map([
	["(", ")"],
	["[", "]"],
]);

/** Whether every bracket closes in order. */
export function balanced(tokens: readonly string[]): boolean {
	const open: string[] = [];
	for (const token of tokens) {
		const closing = CLOSING.get(token);
		if (closing !== undefined) open.push(closing);
		else if ((token === ")" || token === "]") && open.pop() !== token) return false;
	}
	return open.length === 0;
}

const ALLOW = "some ( where ( p.eft == allow ) )";
const NO_DENY = "! some ( where ( p.eft == deny ) )";

/** The profile's own policy effect. Casbin compares an effect as text, so its spacing counts. */
const PROFILE_EFFECT = "some(where (p.eft == allow)) && !some(where (p.eft == deny))";

/** The other effects the analyzer knows, as tokens, and the finding for each. */
const EFFECTS: ReadonlyMap<string, CasbinFindingCode> = new Map([
	[ALLOW, "EFFECT_ALLOW_OVERRIDE"],
	[NO_DENY, "EFFECT_DENY_ONLY"],
	["priority ( p.eft ) || deny", "EFFECT_PRIORITY"],
	["subjectPriority ( p.eft )", "EFFECT_PRIORITY"],
	["subjectPriority ( p.eft ) || deny", "EFFECT_PRIORITY"],
]);

/**
 * The finding for a policy effect, or undefined for the profile's own. `exact` is the effect as
 * Casbin reads it, and only that spelling is the profile's. Any other effect is told by its tokens.
 */
export function classifyEffect(
	{ value, exact }: { readonly value: string; readonly exact: string },
	steps: Steps,
): CasbinFindingCode | undefined {
	const tokens = tokenize(value, steps);
	if (exact === PROFILE_EFFECT) return undefined;
	return EFFECTS.get(tokens?.join(" ") ?? "") ?? "UNKNOWN_EFFECT";
}

/** The model shapes whose matchers the analyzer knows. */
export const SHAPES = ["domain_rbac", "rbac", "acl"] as const;
export type Shape = (typeof SHAPES)[number];

const DOMAIN_LINK = "g ( r.sub , p.sub , r.dom )";
const DOMAIN_EQUALITY = "r.dom == p.dom && r.obj == p.obj && r.act == p.act";
const OBJECT_AND_ACTION = ["r.obj == p.obj", "r.act == p.act"];

/** Whether the matcher is the one the shape stands for. */
export function matchesShape(tokens: readonly string[], shape: Shape): boolean {
	const text = tokens.join(" ");
	if (shape === "domain_rbac")
		return (
			text === `${DOMAIN_LINK} && ${DOMAIN_EQUALITY}` ||
			text === `${DOMAIN_EQUALITY} && ${DOMAIN_LINK}`
		);
	// Without domains the order of the comparisons carries nothing to review.
	const subject = shape === "rbac" ? "g ( r.sub , p.sub )" : "r.sub == p.sub";
	const expected = [subject, ...OBJECT_AND_ACTION].sort().join(" && ");
	return text.split(" && ").sort().join(" && ") === expected;
}

const PATTERN_FUNCTION = /^(?:key(?:Match|Get)\d*|regexMatch|globMatch|ipMatch)$/;
const COMPARISON = /^(?:['"\d]|(?:in|true|false|null|nil)$|[-+*/%<>]|[=!]~|!=|===)/;

/** The distinct findings for a matcher the analyzer does not recognize, in token order. */
export function inspectMatcher(
	tokens: readonly string[],
	roleTypes: ReadonlySet<string>,
): ReadonlySet<CasbinFindingCode> {
	const codes = new Set<CasbinFindingCode>();
	for (const [index, token] of tokens.entries()) {
		if (COMPARISON.test(token)) codes.add("MATCHER_COMPARISON");
		else if (!/^\w/.test(token)) continue;
		else if (tokens[index + 1] !== "(") {
			if (token.split(".").length > 2) codes.add("MATCHER_ATTRIBUTE");
		} else if (token === "eval") codes.add("MATCHER_RULE_EXPRESSION");
		else if (PATTERN_FUNCTION.test(token)) codes.add("MATCHER_PATTERN_FUNCTION");
		else if (!roleTypes.has(token)) codes.add("MATCHER_CUSTOM_FUNCTION");
	}
	return codes;
}
