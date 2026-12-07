import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, prepareAssignments, trustedResource } from "../src";
import { ASSIGNMENT_SNAPSHOT, POLICY_SNAPSHOT, snapshot } from "../src/internal/input";

const policy = definePolicy({
	resources: {
		workspace: { actions: ["read"] },
		project: { parent: "workspace", actions: ["read"] },
	},
	roles: {
		admin: { scope: "workspace", rules: [{ effect: "allow", permission: "project:read" }] },
	},
});
const authorizer = createAuthorizer(policy);
const subject = { type: "user", id: "user-1" } as const;
const resource = trustedResource({ type: "project", id: "project-1" }, [
	{ type: "workspace", id: "workspace-1" },
]);
const request = { permission: "project:read" as const, resource };

function assignment(id = "workspace-1", padding = 0) {
	return {
		subject,
		role: "admin" as const,
		scope: {
			resource: { type: "workspace", id },
			appliesTo: "descendants" as const,
		},
		...(padding > 0 ? { pad: Array.from({ length: padding }, (_, index) => index) } : {}),
	};
}

function nest(depth: number): unknown {
	let value: unknown = "leaf";
	for (let level = 0; level < depth; level++) value = { level: value };
	return value;
}

describe("v4 snapshot reuse", () => {
	test("a prepared collection decides identically to the raw one", () => {
		const raw = [assignment()];
		const prepared = prepareAssignments(raw);
		expect(prepared).toBeDefined();

		expect(authorizer.bind({ subject, assignments: prepared as never }).check(request)).toEqual(
			authorizer.bind({ subject, assignments: raw }).check(request),
		);
		expect(
			authorizer.bind({ subject, assignments: prepared as never }).check(request).allowed,
		).toBe(true);
	});

	test("prepared entries are frozen all the way down", () => {
		const prepared = prepareAssignments([assignment()]) as readonly {
			readonly scope: { readonly resource: unknown };
		}[];
		expect(Object.isFrozen(prepared)).toBe(true);
		expect(Object.isFrozen(prepared[0])).toBe(true);
		expect(Object.isFrozen(prepared[0]?.scope)).toBe(true);
		expect(Object.isFrozen(prepared[0]?.scope.resource)).toBe(true);
	});

	test("a reused entry cannot smuggle an invalid assignment past validation", () => {
		// `scope` is a registered snapshot in its own right, so the reuse path admits it - but it is
		// not a valid assignment, and whole-collection validation must still reject the binding.
		const prepared = prepareAssignments([assignment()]) as readonly { readonly scope: unknown }[];
		const smuggled = prepared[0]?.scope;
		expect(Object.isFrozen(smuggled)).toBe(true);

		const decision = authorizer.bind({ subject, assignments: [smuggled] as never }).check(request);
		expect(decision).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
	});

	test("a proxy cannot impersonate a registered value", () => {
		// Reuse is keyed on identity, so a proxy wrapping a registered entry is a different object
		// and is never substituted for it. It is copied from its own descriptors, or fails closed.
		const prepared = prepareAssignments([assignment()]) as readonly object[];
		const liar = new Proxy(prepared[0] as object, {
			getOwnPropertyDescriptor: (target, key) =>
				key === "role"
					? { value: "no_such_role", writable: false, enumerable: true, configurable: true }
					: Reflect.getOwnPropertyDescriptor(target, key),
		});

		expect(authorizer.bind({ subject, assignments: [liar] as never }).check(request).allowed).toBe(
			false,
		);
	});

	test("populating the registry does not add frozen-state probes to caller snapshots", () => {
		const raw = [assignment()];
		const expected = authorizer.bind({ subject, assignments: raw }).check(request);
		expect(expected.allowed).toBe(true);
		expect(prepareAssignments([])).toBeDefined();
		let probes = 0;
		const proxy = new Proxy(raw, {
			isExtensible() {
				probes++;
				throw new Error("Snapshotting must not inspect caller frozen state");
			},
		});

		expect(authorizer.bind({ subject, assignments: proxy }).check(request)).toEqual(expected);
		expect(probes).toBe(0);
	});

	test("passing the prepared collection itself decides as the original does", () => {
		const raw = [assignment()];
		const prepared = prepareAssignments(raw);
		expect(authorizer.bind({ subject, assignments: prepared as never }).check(request)).toEqual(
			authorizer.bind({ subject, assignments: raw }).check(request),
		);
	});

	test("one invalid raw entry still fails a collection of prepared entries", () => {
		const prepared = prepareAssignments([assignment(), assignment("workspace-2")]);
		expect(prepared).toBeDefined();

		const decision = authorizer
			.bind({
				subject,
				assignments: [...(prepared as never[]), { subject, role: "admin" }] as never,
			})
			.check(request);
		expect(decision).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
	});

	test("the node budget is enforced across reused and fresh entries together", () => {
		const prepared = prepareAssignments(
			Array.from({ length: 240 }, () => assignment("workspace-1")),
		) as readonly never[];
		expect(prepared).toBeDefined();
		expect(
			authorizer.bind({ subject, assignments: prepared as never }).check(request).allowed,
		).toBe(true);

		const extra = Array.from({ length: 7 }, () => assignment("workspace-2", 250));
		// Well under the 256-entry ceiling, so only the combined node budget can reject the snapshot.
		expect(extra.length + prepared.length).toBeLessThan(256);
		expect(() => snapshot([...extra, ...prepared], ASSIGNMENT_SNAPSHOT)).toThrow(
			"value exceeds the maximum size",
		);
		expect(
			authorizer.bind({ subject, assignments: [...extra, ...prepared] as never }).check(request),
		).toMatchObject({
			allowed: false,
			code: "INVALID_ASSIGNMENT",
			// The entry where the shared node budget ran out; no value is named.
			reason: "Assignments contain unsafe values (assignment 233).",
		});

		// With a small prepared set, the snapshot budget holds and shape validation runs instead.
		const small = prepareAssignments([assignment()]) as never[];
		expect(
			authorizer.bind({ subject, assignments: [...extra, ...small] as never }).check(request),
		).toMatchObject({
			allowed: false,
			code: "INVALID_ASSIGNMENT",
			// The padded entries carry an undeclared `pad` key.
			reason:
				"Assignments must be a dense array of valid assignments (assignment 0 has unexpected or missing keys).",
		});
	});

	test("the entry-count ceiling still applies to prepared entries", () => {
		const prepared = prepareAssignments(Array.from({ length: 256 }, () => assignment()));
		expect(prepared).toBeDefined();
		expect(
			authorizer
				.bind({ subject, assignments: [...(prepared as never[]), assignment()] as never })
				.check(request),
		).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
	});

	test("preparation refuses exactly what binding refuses", () => {
		for (const invalid of [
			"not-an-array",
			[{ subject, role: "admin" }],
			[{ ...assignment(), extra: true }],
			[{ ...assignment(), scope: { ...assignment().scope, extra: true } }],
			[{ subject, role: "admin", scope: { resource: { type: "workspace" }, appliesTo: "self" } }],
			[{ subject, role: "admin", scope: { resource: subject, appliesTo: "sideways" } }],
			Array.from({ length: 257 }, () => assignment()),
		]) {
			expect(prepareAssignments(invalid)).toBeUndefined();
			expect(
				authorizer.bind({ subject, assignments: invalid as never }).check(request),
			).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
		}
	});

	test("a snapshot recorded under a laxer profile is not reused under a stricter one", () => {
		// POLICY_SNAPSHOT allows deeper nesting than ASSIGNMENT_SNAPSHOT. If reuse ignored the profile
		// a value recorded under the former would enter a binding without the depth bound applying.
		const deep = snapshot(nest(20), POLICY_SNAPSHOT, {
			nodes: 0,
			seen: new Set<object>(),
			record: true,
		});
		expect(Object.isFrozen(deep)).toBe(true);

		expect(() =>
			snapshot(deep, ASSIGNMENT_SNAPSHOT, { nodes: 0, seen: new Set<object>() }),
		).toThrow();

		expect(
			authorizer
				.bind({ subject, assignments: [{ ...assignment(), pad: deep }] as never })
				.check(request),
		).toMatchObject({ allowed: false, code: "INVALID_ASSIGNMENT" });
	});
});
