import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy } from "../src";
import { formatPath, snapshot, snapshotErrorPath } from "../src/internal/input";

const SECRET = "secret-value-must-not-appear";
const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		document: { parent: "workspace", actions: ["read"] },
	},
	roles: {
		member: { scope: "workspace", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});
const subject = { type: "user", id: "user-1" } as const;
const member = {
	subject,
	role: "member",
	scope: { resource: { type: "workspace", id: "workspace-1" }, appliesTo: "descendants" },
} as const;
const documentResource = (overrides: Record<string, unknown> = {}) => ({
	ref: { type: "document", id: "document-1" },
	ancestors: [{ type: "workspace", id: "workspace-1" }],
	attributes: { title: SECRET },
	...overrides,
});
const accessor = (key: string) =>
	Object.defineProperty({ visible: SECRET }, key, {
		enumerable: true,
		get: () => SECRET,
	});

function reasonFor(binding: Record<string, unknown>, resource: unknown = documentResource()) {
	const decision = createAuthorizer(policy)
		.bind({ subject, assignments: [member], ...binding } as never)
		.check({ permission: "document:read", resource: resource as never });
	expect(decision.allowed).toBe(false);
	expect(decision.reason).not.toContain(SECRET);
	return decision.reason;
}

describe("denials name the malformed input without its value", () => {
	test("snapshot failures record the path from the root", () => {
		let caught: unknown;
		try {
			snapshot({ list: [1, { deep: accessor("bad") }] });
		} catch (error) {
			caught = error;
		}
		expect(snapshotErrorPath(caught)).toEqual(["list", 1, "deep"]);
		expect(formatPath(["list", 1, "deep"])).toBe("list[1].deep");
		expect(formatPath([2, "scope"])).toBe("[2].scope");
		expect(snapshotErrorPath(new Error("other"))).toBeUndefined();
		expect(snapshotErrorPath("not an error")).toBeUndefined();
	});

	test("subject, context, and principals", () => {
		expect(reasonFor({ subject: { ...subject, attributes: { profile: accessor("ssn") } } })).toBe(
			"The subject contains unsafe values (at attributes.profile).",
		);
		expect(reasonFor({ context: { request: { headers: accessor("cookie") } } })).toBe(
			"The authorization context contains unsafe values (at request.headers).",
		);
		expect(reasonFor({ principals: [{ type: "team", id: "a" }, accessor("id")] })).toBe(
			"Principals contain unsafe values (principal 1).",
		);
		expect(reasonFor({ principals: [{ type: "team", id: "a" }, { type: "team" }] })).toBe(
			"Principals must be a dense array of at most 64 references (principal 1 is malformed).",
		);
		expect(reasonFor({ principals: "team" })).toBe(
			"Principals must be a dense array of at most 64 references.",
		);
		expect(reasonFor({ principals: [{ type: "team", id: "a" }, subject] })).toBe(
			"Principals must not repeat the subject (principal 1).",
		);
		expect(
			reasonFor({
				principals: [
					{ type: "team", id: "a" },
					{ type: "team", id: "a" },
				],
			}),
		).toBe("Principals must not contain duplicates (principal 1).");
	});

	test("assignments name the entry and the part that is wrong", () => {
		const scope = { ...member.scope, resource: accessor("id") };
		expect(reasonFor({ assignments: [member, { ...member, scope }] })).toBe(
			"Assignments contain unsafe values (assignment 1 at scope.resource).",
		);
		expect(reasonFor({ assignments: [member, accessor("role")] })).toBe(
			"Assignments contain unsafe values (assignment 1).",
		);
		for (const [entry, problem] of [
			[{ ...member, extra: true }, "has unexpected or missing keys"],
			["member", "has unexpected or missing keys"],
			[{ ...member, subject: { type: "user" } }, "has a malformed subject"],
			[{ ...member, role: "1bad" }, "has a malformed role"],
			[{ ...member, scope: { ...member.scope, appliesTo: "all" } }, "has a malformed scope"],
		] as const)
			expect(reasonFor({ assignments: [member, member, entry] })).toBe(
				`Assignments must be a dense array of valid assignments (assignment 2 ${problem}).`,
			);
		expect(reasonFor({ assignments: {} })).toBe(
			"Assignments must be a dense array of valid assignments.",
		);
		expect(reasonFor({ assignments: [member, { ...member, role: "ghost" }] })).toBe(
			"An assignment names an unknown role (assignment 1).",
		);
		const documentScope = { ...member.scope, resource: { type: "document", id: "d" } };
		expect(reasonFor({ assignments: [member, { ...member, scope: documentScope }] })).toBe(
			"An assignment scope does not match its role (assignment 1).",
		);
	});

	test("resources name the part of the snapshot that is wrong", () => {
		const reason = (resource: unknown) => reasonFor({}, resource);
		const prefix = "The resource or its ancestry is malformed";
		expect(reason(documentResource({ attributes: { title: accessor("text") } }))).toBe(
			`${prefix} (unsafe value at attributes.title).`,
		);
		expect(reason(documentResource({ extra: true }))).toBe(
			`${prefix} (it has unexpected or missing keys).`,
		);
		expect(reason("document")).toBe(`${prefix} (it has unexpected or missing keys).`);
		expect(reason(documentResource({ ref: { type: "document" } }))).toBe(
			`${prefix} (its ref is malformed).`,
		);
		expect(reason(documentResource({ ref: { type: "workspace", id: "w" } }))).toBe(
			`${prefix} (its type does not match the permission).`,
		);
		expect(reason(documentResource({ ancestors: {} }))).toBe(
			`${prefix} (its ancestors are malformed).`,
		);
		expect(reason(documentResource({ ancestors: [{ type: "workspace" }] }))).toBe(
			`${prefix} (ancestor 0 is malformed).`,
		);
		expect(reason(documentResource({ attributes: [] }))).toBe(
			`${prefix} (its attributes are malformed).`,
		);
		expect(reason(documentResource({ ancestors: [{ type: "document", id: "x" }] }))).toBe(
			`${prefix} (ancestor 0 is not the declared parent type).`,
		);
		expect(reason(documentResource({ ancestors: [] }))).toBe(
			`${prefix} (its ancestry stops before the root).`,
		);
		// A failure the snapshot cannot place keeps the plain reason.
		const top = new Proxy(documentResource(), {
			getPrototypeOf() {
				throw new Error(SECRET);
			},
		});
		expect(reason(top)).toBe(`${prefix}.`);
	});

	test("a path recorded for one call never reaches another", () => {
		// A caller-controlled value can throw the same error object in call after call.
		const shared = new Error(SECRET);
		const hostile = () =>
			new Proxy(
				{},
				{
					ownKeys() {
						throw shared;
					},
				},
			);
		const pathOf = (value: unknown): readonly (string | number)[] | undefined => {
			try {
				snapshot(value);
			} catch (error) {
				expect(error).toBe(shared);
				return snapshotErrorPath(error);
			}
			throw new Error("the snapshot was expected to fail");
		};

		// Each denial names only its own call's path.
		for (const key of ["firstTenant", "secondTenant", "thirdTenant"]) {
			expect(reasonFor({ subject: { ...subject, attributes: { [key]: hostile() } } })).toBe(
				`The subject contains unsafe values (at attributes.${key}).`,
			);
		}
		expect(reasonFor({ context: { request: { headers: hostile() } } })).toBe(
			"The authorization context contains unsafe values (at request.headers).",
		);

		// The path does not grow with the number of calls: it is bounded by the nesting of one value.
		for (let call = 0; call < 50; call++) {
			expect(pathOf({ list: [0, { key: hostile() }] })).toEqual(["list", 1, "key"]);
		}

		// A later call that fails at its root, with no path of its own, does not report an old one.
		expect(pathOf({ nested: hostile() })).toEqual(["nested"]);
		expect(pathOf(hostile())).toBeUndefined();
		expect(reasonFor({ subject: { ...subject, attributes: { again: hostile() } } })).toBe(
			"The subject contains unsafe values (at attributes.again).",
		);

		// A thrown value that is not an object carries no path, at the root or below it.
		const throwsString = () =>
			new Proxy(
				{},
				{
					ownKeys() {
						throw "not an error object";
					},
				},
			);
		for (const value of [throwsString(), { nested: throwsString() }]) {
			let caught: unknown;
			try {
				snapshot(value);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBe("not an error object");
			expect(snapshotErrorPath(caught)).toBeUndefined();
		}
	});
});
