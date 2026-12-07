import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, type PolicyRule } from "../src";

const resources = {
	workspace: { actions: ["read"] },
	document: { parent: "workspace", actions: ["read"] },
} as const;

const subject = { type: "user", id: "user-1" } as const;
type DocumentRule = PolicyRule<"document:read">;
const assignment = {
	subject,
	role: "member" as const,
	scope: { resource: { type: "workspace", id: "workspace-1" }, appliesTo: "descendants" as const },
};

const documentResource = () => ({
	ref: { type: "document", id: "document-1" },
	ancestors: [{ type: "workspace", id: "workspace-1" }],
	attributes: {},
});

const authorizationWith = (rules: readonly DocumentRule[]) =>
	createAuthorizer(
		definePolicy({ resources, roles: { member: { scope: "workspace", rules: [...rules] } } }),
	).bind({ subject, assignments: [assignment] });

/** Read the document, or one field of it, and report the decision code. */
const readCode = (authorization: ReturnType<typeof authorizationWith>, field?: string) =>
	authorization.check({
		permission: "document:read",
		resource: documentResource(),
		...(field === undefined ? {} : { field }),
	}).code;

/** Allow every read, then deny the given field patterns. */
const denyFields = (fields: readonly string[]) =>
	authorizationWith([
		{ effect: "allow", permission: "document:read" },
		{ effect: "deny", permission: "document:read", fields },
	]);

describe("v4 field-restricted deny overlap", () => {
	test("a field-restricted deny matches requests for ancestors and descendants of a denied path", () => {
		const authorization = denyFields(["metadata.secret"]);

		for (const field of [undefined, "metadata.secret", "metadata", "metadata.secret.value"]) {
			expect({ field, code: readCode(authorization, field) }).toEqual({
				field,
				code: "EXPLICIT_DENY",
			});
		}
		// Overlap is segment-wise: a shared string prefix or a sibling path is not an overlap.
		for (const field of ["title", "metadata.public", "metadata.secretive", "metadataSecret"]) {
			expect({ field, code: readCode(authorization, field) }).toEqual({ field, code: "ALLOWED" });
		}
	});

	test("single- and recursive-wildcard denies match every request that may expose a matched path", () => {
		const cases: readonly {
			readonly pattern: string;
			readonly denied: readonly string[];
			readonly allowed: readonly string[];
		}[] = [
			{
				pattern: "*.secret",
				denied: ["metadata", "title", "metadata.secret", "metadata.secret.value"],
				allowed: ["metadata.public", "metadata.public.secret"],
			},
			{
				pattern: "metadata.*",
				denied: ["metadata", "metadata.visibility", "metadata.visibility.level"],
				allowed: ["title", "metadataExtra", "profile.metadata"],
			},
			{
				pattern: "metadata.**.secret",
				denied: ["metadata", "metadata.secret", "metadata.a.b", "metadata.a.secret.value"],
				allowed: ["title", "profile.metadata.secret"],
			},
			{
				// A leading recursive wildcard can reach below any field, so it denies every field.
				pattern: "**.secret",
				denied: ["title", "metadata.public", "secret"],
				allowed: [],
			},
		];

		for (const { pattern, denied, allowed } of cases) {
			const authorization = denyFields([pattern]);
			expect({ pattern, code: readCode(authorization) }).toEqual({
				pattern,
				code: "EXPLICIT_DENY",
			});
			for (const field of denied) {
				expect({ pattern, field, code: readCode(authorization, field) }).toEqual({
					pattern,
					field,
					code: "EXPLICIT_DENY",
				});
			}
			for (const field of allowed) {
				expect({ pattern, field, code: readCode(authorization, field) }).toEqual({
					pattern,
					field,
					code: "ALLOWED",
				});
			}
		}
	});

	test("field-restricted allows still grant only fields their patterns match exactly", () => {
		const authorization = authorizationWith([
			{ effect: "allow", permission: "document:read", fields: ["metadata.*", "profile.name"] },
		]);

		for (const field of ["metadata.visibility", "profile.name"]) {
			expect({ field, code: readCode(authorization, field) }).toEqual({ field, code: "ALLOWED" });
		}
		for (const field of [undefined, "metadata", "metadata.visibility.level", "profile"]) {
			expect({ field, code: readCode(authorization, field) }).toEqual({
				field,
				code: "NOT_GRANTED",
			});
		}
	});

	test("overlap matching stays a bounded decision at the maximum field depth", () => {
		const authorization = denyFields([[...Array(15).fill("*"), "secret"].join(".")]);
		const recursive = denyFields([`${Array(15).fill("**").join(".")}.secret`]);
		const prefix = Array(15).fill("part").join(".");

		expect(readCode(authorization, prefix)).toBe("EXPLICIT_DENY");
		expect(readCode(authorization, `${prefix}.secret`)).toBe("EXPLICIT_DENY");
		expect(readCode(authorization, `${prefix}.other`)).toBe("ALLOWED");
		expect(readCode(recursive, `${prefix}.other`)).toBe("EXPLICIT_DENY");
	});

	test("deny overlap and allow exactness agree with a brute-force path oracle", () => {
		const words = (alphabet: readonly string[], maxLength: number): string[] => {
			const result: string[] = [];
			let level: string[][] = [[]];
			for (let length = 1; length <= maxLength; length++) {
				level = level.flatMap((prefix) => alphabet.map((segment) => [...prefix, segment]));
				result.push(...level.map((segments) => segments.join(".")));
			}
			return result;
		};
		// Literal segments from a two-word vocabulary plus both wildcards; the third field segment is
		// a name no literal pattern segment uses, so wildcard-only matches are exercised.
		const patterns = words(["a", "b", "*", "**"], 3);
		const fields = words(["a", "b", "c"], 3);
		// Any overlap has a witness at most |field| + |pattern| segments long: `**` can always stop
		// matching once the field is consumed, so concrete paths up to six segments are enough.
		const paths = words(["a", "b", "c"], 6);
		const oracle = (pattern: string) => {
			const source = pattern
				.split(".")
				.map((segment) =>
					segment === "**" ? "(?:\\.[^.]+)*" : segment === "*" ? "\\.[^.]+" : `\\.${segment}`,
				)
				.join("");
			const expression = new RegExp(`^${source}$`);
			return (path: string) => expression.test(`.${path}`);
		};
		const related = (left: string, right: string) =>
			left === right || left.startsWith(`${right}.`) || right.startsWith(`${left}.`);

		const mismatches: string[] = [];
		for (const pattern of patterns) {
			const matches = oracle(pattern);
			const matchedPaths = paths.filter(matches);
			const deny = denyFields([pattern]);
			const allow = authorizationWith([
				{ effect: "allow", permission: "document:read", fields: [pattern] },
			]);
			if (readCode(deny) !== "EXPLICIT_DENY") mismatches.push(`deny ${pattern} / (none)`);
			if (readCode(allow) !== "NOT_GRANTED") mismatches.push(`allow ${pattern} / (none)`);
			for (const field of fields) {
				const overlaps = matchedPaths.some((path) => related(path, field));
				if ((readCode(deny, field) === "EXPLICIT_DENY") !== overlaps)
					mismatches.push(`deny ${pattern} / ${field}`);
				if ((readCode(allow, field) === "ALLOWED") !== matches(field))
					mismatches.push(`allow ${pattern} / ${field}`);
			}
		}
		expect(mismatches).toEqual([]);
	});
});
