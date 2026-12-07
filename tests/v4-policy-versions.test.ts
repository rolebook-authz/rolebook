import { describe, expect, test } from "bun:test";
import {
	canonicalPolicyJson,
	canonicalValueJson,
	createAuthorizer,
	definePolicy,
	diffPolicies,
	trustedResource,
} from "../src";

const resources = {
	document: { actions: ["comment", "read"] },
	folder: { parent: "document", actions: ["read"] },
} as const;

function allow<const T extends string>(permission: T) {
	return { effect: "allow" as const, permission };
}
function deny<const T extends string>(permission: T) {
	return { effect: "deny" as const, permission };
}

describe("policy versions", () => {
	test("canonical JSON ignores input key order", () => {
		const first = {
			version: "left",
			resources: {
				folder: { actions: ["read"], parent: "document" },
				document: { actions: ["comment", "read"] },
			},
			roles: {
				reader: {
					rules: [{ permission: "document:read", effect: "allow" as const }],
					scope: "document",
				},
			},
		};
		const second = {
			roles: {
				reader: {
					scope: "document",
					rules: [{ effect: "allow" as const, permission: "document:read" }],
				},
			},
			resources: {
				document: { actions: ["comment", "read"] },
				folder: { parent: "document", actions: ["read"] },
			},
			version: "right",
		};
		expect(canonicalPolicyJson(first)).toBe(canonicalPolicyJson(second));
	});

	test("diff treats reordered actions and inherited roles as sets", () => {
		const make = (actions: string[], inherits: string[]) => ({
			resources: { document: { actions } },
			roles: {
				a: { scope: "document", rules: [allow("document:read")] },
				b: { scope: "document", rules: [deny("document:comment")] },
				c: { scope: "document", rules: [], inherits },
			},
		});
		expect(
			diffPolicies(make(["read", "comment"], ["a", "b"]), make(["comment", "read"], ["b", "a"]))
				.identical,
		).toBe(true);
	});

	test("canonical JSON omits the version label", () => {
		const body = {
			resources,
			roles: { reader: { scope: "document", rules: [allow("document:read")] } },
		};
		const labeled = canonicalPolicyJson({ ...body, version: "4.0.0" });
		expect(labeled).toBe(canonicalPolicyJson(body));
		expect(labeled).not.toContain("version");
	});

	test("canonical JSON preserves rule order", () => {
		const forward = canonicalPolicyJson({
			resources,
			roles: {
				reader: { scope: "document", rules: [allow("document:read"), deny("document:comment")] },
			},
		});
		const reversed = canonicalPolicyJson({
			resources,
			roles: {
				reader: { scope: "document", rules: [deny("document:comment"), allow("document:read")] },
			},
		});
		expect(forward).not.toBe(reversed);
		expect(forward.indexOf("document:read")).toBeLessThan(forward.indexOf("document:comment"));
		expect(reversed.indexOf("document:comment")).toBeLessThan(reversed.indexOf("document:read"));
	});

	test("canonical JSON round-trips through definePolicy", () => {
		const policy = definePolicy({
			version: "round",
			resources,
			roles: {
				reader: {
					scope: "document",
					rules: [
						{
							effect: "allow",
							permission: "document:read",
							where: {
								fact: "resource.ownerId",
								operator: "equals",
								value: { fact: "subject.id" },
							},
							fields: ["title"],
						},
					],
				},
			},
		});
		const out = canonicalPolicyJson(policy);
		expect(canonicalPolicyJson(definePolicy(JSON.parse(out)))).toBe(out);
	});

	test("canonical JSON rejects an invalid policy like definePolicy", () => {
		const invalid = { resources: {}, roles: {} };
		let fromDefine = "";
		let fromCanonical = "";
		try {
			definePolicy(invalid);
		} catch (error) {
			fromDefine = error instanceof Error ? error.message : "";
		}
		try {
			canonicalPolicyJson(invalid);
		} catch (error) {
			fromCanonical = error instanceof Error ? error.message : "";
		}
		expect(fromDefine.startsWith("Invalid Rolebook policy:")).toBe(true);
		expect(fromCanonical).toBe(fromDefine);
	});

	test("diff of identical policies is identical even when labels differ", () => {
		const body = {
			resources,
			roles: { reader: { scope: "document", rules: [allow("document:read")] } },
		};
		const both = diffPolicies({ ...body, version: "one" }, { ...body, version: "two" });
		expect(both.identical).toBe(true);
		expect(both.version).toEqual({ from: "one", to: "two" });
		expect(both.resources.changed).toEqual([]);
		expect(both.roles.changed).toEqual([]);
		const onlyFrom = diffPolicies({ ...body, version: "one" }, body);
		expect(onlyFrom.identical).toBe(true);
		expect(onlyFrom.version).toEqual({ from: "one" });
		expect(Object.hasOwn(onlyFrom.version ?? {}, "to")).toBe(false);
		const onlyTo = diffPolicies(body, { ...body, version: "two" });
		expect(onlyTo.identical).toBe(true);
		expect(onlyTo.version).toEqual({ to: "two" });
		const neither = diffPolicies(body, body);
		expect(neither.identical).toBe(true);
		expect(neither.version).toBeUndefined();
	});

	test("diff reports added, removed and changed resources", () => {
		const from = definePolicy({
			resources: {
				legacy: { actions: ["read"] },
				note: { actions: ["read"] },
				organization: { actions: ["read"] },
				workspace: { parent: "organization", actions: ["read", "update"] },
				project: { parent: "workspace", actions: ["read"] },
			},
			roles: {
				reader: { scope: "organization", rules: [allow("organization:read")] },
			},
		});
		const to = definePolicy({
			resources: {
				note: { parent: "organization", actions: ["read"] },
				organization: { actions: ["audit", "read"] },
				workspace: { actions: ["delete", "read"] },
				project: { parent: "organization", actions: ["read"] },
				document: { parent: "project", actions: ["read"] },
			},
			roles: {
				reader: { scope: "organization", rules: [allow("organization:read")] },
			},
		});
		const diff = diffPolicies(from, to);
		expect(diff.identical).toBe(false);
		expect(diff.resources.added).toEqual(["document"]);
		expect(diff.resources.removed).toEqual(["legacy"]);
		expect(diff.resources.changed.map((change) => change.resourceType)).toEqual([
			"note",
			"organization",
			"project",
			"workspace",
		]);
		const note = diff.resources.changed.find((change) => change.resourceType === "note");
		expect(note?.parent).toEqual({ to: "organization" });
		expect(Object.hasOwn(note?.parent ?? {}, "from")).toBe(false);
		const project = diff.resources.changed.find((change) => change.resourceType === "project");
		expect(project?.parent).toEqual({ from: "workspace", to: "organization" });
		expect(project?.actionsAdded).toEqual([]);
		expect(project?.actionsRemoved).toEqual([]);
		const workspace = diff.resources.changed.find((change) => change.resourceType === "workspace");
		expect(workspace?.actionsAdded).toEqual(["delete"]);
		expect(workspace?.actionsRemoved).toEqual(["update"]);
		expect(workspace?.parent).toEqual({ from: "organization" });
		expect(Object.hasOwn(workspace?.parent ?? {}, "to")).toBe(false);
		const organization = diff.resources.changed.find(
			(change) => change.resourceType === "organization",
		);
		expect(organization?.actionsAdded).toEqual(["audit"]);
		expect(organization?.actionsRemoved).toEqual([]);
		expect(organization?.parent).toBeUndefined();
	});

	test("diff reports added, removed and changed roles with direct-rule multisets", () => {
		const from = definePolicy({
			resources,
			roles: {
				viewer: {
					scope: "document",
					rules: [allow("document:read"), allow("document:read")],
				},
				editor: {
					scope: "document",
					inherits: ["viewer"],
					rules: [allow("document:comment")],
				},
				folder_reader: { scope: "folder", rules: [allow("folder:read")] },
				retired: { scope: "document", rules: [allow("document:comment")] },
			},
		});
		const to = definePolicy({
			resources,
			roles: {
				viewer: { scope: "document", rules: [allow("document:read")] },
				editor: {
					scope: "document",
					inherits: ["viewer"],
					rules: [allow("document:comment"), deny("document:comment")],
				},
				folder_reader: { scope: "document", rules: [allow("document:read")] },
				keeper: { scope: "document", rules: [allow("document:read")] },
			},
		});
		const diff = diffPolicies(from, to);
		expect(diff.roles.added).toEqual(["keeper"]);
		expect(diff.roles.removed).toEqual(["retired"]);
		const viewer = diff.roles.changed.find((change) => change.role === "viewer");
		expect(viewer?.rulesAdded).toEqual([]);
		expect(viewer?.rulesRemoved).toEqual([allow("document:read")]);
		expect(viewer?.rulesReordered).toBe(false);
		const editor = diff.roles.changed.find((change) => change.role === "editor");
		expect(editor?.rulesAdded).toEqual([deny("document:comment")]);
		expect(editor?.rulesRemoved).toEqual([]);
		const folder = diff.roles.changed.find((change) => change.role === "folder_reader");
		expect(folder?.scope).toEqual({ from: "folder", to: "document" });
		expect(folder?.rulesRemoved.map((rule) => rule.permission)).toEqual(["folder:read"]);
		expect(folder?.rulesAdded.map((rule) => rule.permission)).toEqual(["document:read"]);
	});

	test("diff reports reordered rules without adds or removes", () => {
		const from = definePolicy({
			resources,
			roles: {
				reader: { scope: "document", rules: [allow("document:read"), allow("document:comment")] },
			},
		});
		const to = definePolicy({
			resources,
			roles: {
				reader: { scope: "document", rules: [allow("document:comment"), allow("document:read")] },
			},
		});
		const diff = diffPolicies(from, to);
		expect(diff.identical).toBe(false);
		expect(diff.roles.changed).toHaveLength(1);
		const change = diff.roles.changed[0];
		expect(change?.rulesReordered).toBe(true);
		expect(change?.rulesAdded).toEqual([]);
		expect(change?.rulesRemoved).toEqual([]);
		expect(change?.effectiveRulesAdded).toEqual([]);
		expect(change?.effectiveRulesRemoved).toEqual([]);
	});

	test("diff reports effective-rule changes reached through inheritance", () => {
		const from = definePolicy({
			resources,
			roles: {
				base: { scope: "document", rules: [allow("document:read")] },
				child: { scope: "document", inherits: ["base"], rules: [allow("document:comment")] },
			},
		});
		const to = definePolicy({
			resources,
			roles: {
				base: { scope: "document", rules: [allow("document:comment")] },
				child: { scope: "document", inherits: ["base"], rules: [allow("document:comment")] },
			},
		});
		const diff = diffPolicies(from, to);
		const child = diff.roles.changed.find((change) => change.role === "child");
		expect(child?.scope).toBeUndefined();
		expect(child?.inheritsAdded).toEqual([]);
		expect(child?.inheritsRemoved).toEqual([]);
		expect(child?.rulesAdded).toEqual([]);
		expect(child?.rulesRemoved).toEqual([]);
		expect(child?.rulesReordered).toBe(false);
		expect(child?.effectiveRulesRemoved).toEqual([allow("document:read")]);
		expect(child?.effectiveRulesAdded).toEqual([allow("document:comment")]);
		const base = diff.roles.changed.find((change) => change.role === "base");
		expect(base?.rulesRemoved).toEqual([allow("document:read")]);
		expect(base?.rulesAdded).toEqual([allow("document:comment")]);
	});

	test("diff output is deeply frozen", () => {
		const diff = diffPolicies(
			definePolicy({
				version: "from",
				resources: {
					document: { parent: "folder", actions: ["read"] },
					folder: { actions: ["read"] },
				},
				roles: {
					base: { scope: "folder", rules: [allow("folder:read")] },
					reader: {
						scope: "folder",
						inherits: ["base"],
						rules: [allow("folder:read"), allow("document:read")],
					},
				},
			}),
			definePolicy({
				version: "to",
				resources: {
					document: { actions: ["comment", "read"] },
					note: { actions: ["read"] },
				},
				roles: {
					reader: {
						scope: "document",
						rules: [allow("document:comment"), deny("document:read")],
					},
					note_reader: { scope: "note", rules: [allow("note:read")] },
				},
			}),
		);
		expect(Object.isFrozen(diff)).toBe(true);
		expect(Object.isFrozen(diff.version)).toBe(true);
		expect(Object.isFrozen(diff.resources)).toBe(true);
		expect(Object.isFrozen(diff.resources.added)).toBe(true);
		expect(Object.isFrozen(diff.resources.removed)).toBe(true);
		expect(Object.isFrozen(diff.resources.changed)).toBe(true);
		expect(Object.isFrozen(diff.roles)).toBe(true);
		expect(Object.isFrozen(diff.roles.added)).toBe(true);
		expect(Object.isFrozen(diff.roles.removed)).toBe(true);
		expect(Object.isFrozen(diff.roles.changed)).toBe(true);
		for (const change of diff.resources.changed) {
			expect(Object.isFrozen(change)).toBe(true);
			expect(Object.isFrozen(change.actionsAdded)).toBe(true);
			expect(Object.isFrozen(change.actionsRemoved)).toBe(true);
			if (change.parent) expect(Object.isFrozen(change.parent)).toBe(true);
		}
		for (const change of diff.roles.changed) {
			expect(Object.isFrozen(change)).toBe(true);
			expect(Object.isFrozen(change.inheritsAdded)).toBe(true);
			expect(Object.isFrozen(change.inheritsRemoved)).toBe(true);
			expect(Object.isFrozen(change.rulesAdded)).toBe(true);
			expect(Object.isFrozen(change.rulesRemoved)).toBe(true);
			expect(Object.isFrozen(change.effectiveRulesAdded)).toBe(true);
			expect(Object.isFrozen(change.effectiveRulesRemoved)).toBe(true);
			if (change.scope) expect(Object.isFrozen(change.scope)).toBe(true);
			for (const rule of [...change.rulesAdded, ...change.effectiveRulesAdded])
				expect(Object.isFrozen(rule)).toBe(true);
		}
		expect(() => {
			(diff.resources.added as string[]).push("extra");
		}).toThrow();
	});

	test("canonicalValueJson sorts keys and round-trips unsorted rules", () => {
		const rules = [
			{
				permission: "document:read",
				fields: ["title"],
				effect: "allow" as const,
				where: { value: null, operator: "equals", fact: "resource.ownerId" },
			},
			{
				effect: "deny" as const,
				permission: "document:comment",
				where: { operator: "equals", fact: "resource.locked", value: true },
			},
		];
		const json = canonicalValueJson(rules);
		expect(json).toBe(
			'[{"effect":"allow","fields":["title"],"permission":"document:read","where":{"fact":"resource.ownerId","operator":"equals","value":null}},{"effect":"deny","permission":"document:comment","where":{"fact":"resource.locked","operator":"equals","value":true}}]',
		);
		expect(canonicalValueJson(JSON.parse(json))).toBe(json);
		expect(canonicalValueJson(false)).toBe("false");
		expect(canonicalValueJson(0)).toBe("0");
		expect(canonicalValueJson(-1.5)).toBe("-1.5");
	});

	test("canonicalValueJson rejects undefined, non-finite numbers, accessors and toJSON objects", () => {
		expect(() => canonicalValueJson(undefined)).toThrow(TypeError);
		expect(() => canonicalValueJson(Number.NaN)).toThrow(TypeError);
		expect(() => canonicalValueJson(Number.POSITIVE_INFINITY)).toThrow(TypeError);
		expect(() => canonicalValueJson(Symbol("no"))).toThrow(TypeError);
		expect(() => canonicalValueJson(1n)).toThrow(TypeError);
		let read = false;
		expect(() =>
			canonicalValueJson({
				get secret() {
					read = true;
					return 1;
				},
			}),
		).toThrow(TypeError);
		expect(read).toBe(false);
		const items: unknown[] = [];
		Object.defineProperty(items, 0, {
			enumerable: true,
			get() {
				read = true;
				return 1;
			},
		});
		expect(() => canonicalValueJson(items)).toThrow(TypeError);
		expect(read).toBe(false);
		const hole: unknown[] = [];
		hole.length = 1;
		expect(() => canonicalValueJson(hole)).toThrow(TypeError);
		let called = false;
		expect(() =>
			canonicalValueJson({
				toJSON() {
					called = true;
					return { hidden: true };
				},
			}),
		).toThrow(TypeError);
		expect(called).toBe(false);
		expect(() => canonicalValueJson(new Date())).toThrow(TypeError);
		const cycle: unknown[] = [];
		cycle.push(cycle);
		expect(() => canonicalValueJson(cycle)).toThrow(TypeError);
		const loop: { self?: unknown } = {};
		loop.self = loop;
		expect(() => canonicalValueJson(loop)).toThrow(TypeError);
	});

	test("an authorizer keeps deciding with its own version after another version compiles", () => {
		const v1 = definePolicy({
			version: "v1",
			resources: { document: { actions: ["read"] } },
			roles: { reader: { scope: "document", rules: [allow("document:read")] } },
		});
		const authorizer = createAuthorizer(v1);
		const v2 = definePolicy({
			version: "v2",
			resources: { document: { actions: ["read"] } },
			roles: { reader: { scope: "document", rules: [deny("document:read")] } },
		});
		const later = createAuthorizer(v2);
		const request = () => ({
			subject: { type: "user", id: "user-1" },
			assignments: [
				{
					subject: { type: "user", id: "user-1" },
					role: "reader" as const,
					scope: {
						resource: { type: "document", id: "document-1" },
						appliesTo: "self" as const,
					},
				},
			],
			permission: "document:read" as const,
			resource: trustedResource({ type: "document", id: "document-1" }),
		});
		const first = authorizer.check(request());
		const second = later.check(request());
		expect(first.allowed).toBe(true);
		expect(first.policyVersion).toBe("v1");
		expect(second.allowed).toBe(false);
		expect(second.policyVersion).toBe("v2");
		expect(Object.isFrozen(v1)).toBe(true);
		expect(Object.isFrozen(v2)).toBe(true);
	});
});
