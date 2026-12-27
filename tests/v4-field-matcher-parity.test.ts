import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, PolicyError, type PolicyRule } from "../src";

const subject = { type: "user", id: "user-1" } as const;
const document = { type: "document", id: "document-1" } as const;
const resource = { ref: document, ancestors: [], attributes: {} };
/** The documented segment limit of a field path and of a pattern. */
const MAX_SEGMENTS = 16;

/**
 * The reference matcher: one recursive search for every pattern, with no shortcut for patterns
 * without `**`. The evaluator must agree with it on every input.
 */
function referenceMatch(pattern: string, field: string, overlap: boolean): boolean {
	const patternSegments = pattern.split(".");
	const fieldSegments = field.split(".");
	const states = new Map<string, boolean>();
	const visit = (patternIndex: number, fieldIndex: number): boolean => {
		const patternDone = patternIndex === patternSegments.length;
		const fieldDone = fieldIndex === fieldSegments.length;
		if (overlap && (patternDone || fieldDone)) return true;
		const key = `${patternIndex}:${fieldIndex}`;
		if (states.has(key)) return states.get(key) ?? false;
		const result = patternDone
			? fieldDone
			: patternSegments[patternIndex] === "**"
				? visit(patternIndex + 1, fieldIndex) || (!fieldDone && visit(patternIndex, fieldIndex + 1))
				: !fieldDone &&
					(patternSegments[patternIndex] === "*" ||
						patternSegments[patternIndex] === fieldSegments[fieldIndex]) &&
					visit(patternIndex + 1, fieldIndex + 1);
		states.set(key, result);
		return result;
	};
	return visit(0, 0);
}

/** An authorization whose only field-restricted rule has `effect` and `fields`. */
function restricted(effect: "allow" | "deny", fields: readonly string[]) {
	const permission = "document:read";
	const rule: PolicyRule<"document:read"> = { effect, permission, fields };
	return createAuthorizer(
		definePolicy({
			resources: { document: { actions: ["read"] } },
			roles: {
				member: {
					scope: "document",
					rules: effect === "deny" ? [{ effect: "allow", permission }, rule] : [rule],
				},
			},
		}),
	).bind({
		subject,
		assignments: [
			{ subject, role: "member", scope: { resource: document, appliesTo: "self" as const } },
		],
	});
}

/** Whether the field-restricted rule matched, read from the decision it leads to. */
function ruleMatched(
	authorization: ReturnType<typeof restricted>,
	effect: "allow" | "deny",
	field: string | undefined,
): boolean {
	const { code } = authorization.check({
		permission: "document:read",
		resource,
		...(field === undefined ? {} : { field }),
	});
	expect(["ALLOWED", "EXPLICIT_DENY", "NOT_GRANTED"]).toContain(code);
	return effect === "deny" ? code === "EXPLICIT_DENY" : code === "ALLOWED";
}

/** Every dot-separated path of 1 to `length` segments over `alphabet`. */
function paths(alphabet: readonly string[], length: number): string[] {
	const all: string[] = [];
	let previous = [""];
	for (let size = 1; size <= length; size++) {
		previous = previous.flatMap((prefix) =>
			alphabet.map((segment) => (prefix === "" ? segment : `${prefix}.${segment}`)),
		);
		all.push(...previous);
	}
	return all;
}

/** Compare the evaluator with the reference and return the inputs on which they differ. */
function differences(patterns: readonly string[], fields: readonly string[]): string[] {
	const found: string[] = [];
	for (const effect of ["allow", "deny"] as const)
		for (const pattern of patterns) {
			const authorization = restricted(effect, [pattern]);
			for (const field of fields)
				if (
					ruleMatched(authorization, effect, field) !==
					referenceMatch(pattern, field, effect === "deny")
				)
					found.push(`${effect} ${pattern} on ${field}`);
		}
	return found;
}

describe("field matcher parity", () => {
	test("every short pattern agrees with the reference on every short field", () => {
		const patterns = paths(["a", "b", "*", "**"], 3);
		const fields = paths(["a", "b"], 4);
		expect([patterns.length, fields.length]).toEqual([84, 30]);
		expect(differences(patterns, fields)).toEqual([]);
	});

	test("patterns and fields at the segment limit agree with the reference", () => {
		const names = Array.from({ length: MAX_SEGMENTS }, (_, index) => `s${index}`);
		const replaced = (index: number, segment: string) => names.with(index, segment).join(".");
		const last = MAX_SEGMENTS - 1;
		const patterns = [
			names.join("."),
			names.slice(0, last).join("."),
			names.map(() => "*").join("."),
			names.map(() => "**").join("."),
			...[0, 7, last].flatMap((index) => [
				replaced(index, "*"),
				replaced(index, "**"),
				replaced(index, "other"),
			]),
		];
		const fields = [
			"s0",
			"s1",
			names.slice(0, last).join("."),
			names.join("."),
			...[0, 7, last].map((index) => replaced(index, "changed")),
		];
		expect(differences(patterns, fields)).toEqual([]);

		const tooDeep = [...names, "extra"].join(".");
		for (const effect of ["allow", "deny"] as const) {
			expect(() => restricted(effect, [tooDeep])).toThrow(PolicyError);
			expect(
				restricted(effect, ["**"]).check({
					permission: "document:read",
					resource,
					field: tooDeep,
				}).code,
			).toBe("INVALID_REQUEST");
		}
	});

	test("a rule with many patterns matches when any one of them does", () => {
		const patterns = ["title", "metadata.*", "owner.**.id", "*.secret"];
		const fields = [
			"title",
			"title.short",
			"metadata",
			"metadata.color",
			"metadata.color.name",
			"owner",
			"owner.id",
			"owner.team.id",
			"owner.team",
			"notes.secret",
			"notes",
			"x.y",
		];
		for (const effect of ["allow", "deny"] as const) {
			const authorization = restricted(effect, patterns);
			for (const field of fields)
				expect({ effect, field, matched: ruleMatched(authorization, effect, field) }).toEqual({
					effect,
					field,
					matched: patterns.some((pattern) => referenceMatch(pattern, field, effect === "deny")),
				});
		}
	});

	test("a request without a field matches every restricted deny and no restricted allow", () => {
		for (const pattern of ["a", "a.b", "*", "*.b", "**", "a.**"]) {
			expect(ruleMatched(restricted("deny", [pattern]), "deny", undefined)).toBe(true);
			expect(ruleMatched(restricted("allow", [pattern]), "allow", undefined)).toBe(false);
		}
	});
});
