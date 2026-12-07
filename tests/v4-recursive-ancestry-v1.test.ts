/**
 * Core suite for capability `core.recursive-ancestry/1` (ROLEBOOK-71, gate 1).
 *
 * Requirements source: `core.recursive-ancestry/1` (docs/SECURITY_MODEL.md, invariant 3;
 * docs/decision-contract/CONTRACT_V1.md). Expected values are written from that contract, never
 * from Core output. The frozen suites stay untouched: `core-decision-suite-v1.json` and the
 * ROLEBOOK-72 `rolebook/decision-contract/v1` corpus. v1 requires a policy spelling `recursive` to
 * be rejected (its C2, C36, W15); this capability is an intentional, versioned grammar extension
 * that accepts `recursive: true`. It preserves every input v1 admits and every frozen v1 vector and
 * probe, but not v1's rejection of `recursive: true` (docs/decision-contract/CONTRACT_V1.md,
 * "Versioned extension: core.recursive-ancestry/1"). A changed rule here is a new capability id and
 * a new suite version, never an edit of this one.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	type AuthorizationDecision,
	canonicalPolicyJson,
	createAuthorizer,
	definePolicy,
	diffPolicies,
	PolicyError,
	type ResourceDefinition,
	type ResourceRef,
	type RolebookPolicy,
} from "../src";
import {
	analyzePolicy,
	compilePolicy as compileWithSchema,
	defineFactSchema,
} from "../src/authoring";

const SUITE = "core.recursive-ancestry/1";

type Resources = Record<string, { actions: string[]; parent?: string; recursive?: unknown }>;

/** A policy with one allow-everything role per type, so every declared type compiles a scope. */
function policyOf(resources: Resources): Record<string, unknown> {
	const roles: Record<string, unknown> = {};
	for (const type of Object.keys(resources))
		roles[`${type}_viewer`] = {
			scope: type,
			rules: [{ effect: "allow", permission: `${type}:*` }],
		};
	return { resources, roles };
}

function refusal(policy: unknown): { code: string; message: string; location: unknown } {
	try {
		definePolicy(policy as never);
	} catch (error) {
		if (!(error instanceof PolicyError)) throw error;
		return { code: error.code, message: error.message, location: error.location };
	}
	throw new Error("The policy compiled, but the contract refuses it.");
}

// document -> folder* -> workspace -> organization (the fixture policy `nested-folders`).
const NESTED: Resources = {
	organization: { actions: ["read"] },
	workspace: { parent: "organization", actions: ["read"] },
	folder: { parent: "workspace", actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read", "update"] },
};
// document -> folder* (the fixture policy `folder-forest`: folder has no parent).
const FOREST: Resources = {
	folder: { actions: ["read"], recursive: true },
	document: { parent: "folder", actions: ["read"] },
};

const ref = (type: string, id: string): ResourceRef => ({ type, id });
const folders = (count: number, offset = 0) =>
	Array.from({ length: count }, (_unused, index) => ref("folder", `f${index + offset}`));
const ROOTS = [ref("workspace", "w1"), ref("organization", "o1")];

/** Core's verdict on a chain alone: an accepted chain with no assignments is NOT_GRANTED. */
function chain(
	policy: RolebookPolicy,
	resource: ResourceRef,
	ancestors: readonly ResourceRef[],
): AuthorizationDecision {
	const action = policy.resources[resource.type]?.actions[0] ?? "read";
	return createAuthorizer(policy).check({
		subject: { type: "user", id: "probe" },
		assignments: [],
		permission: `${resource.type}:${action}`,
		resource: { ref: resource, ancestors, attributes: {} },
	});
}

/** A chain verdict: the decision code, plus the reason of a refusal. */
interface Verdict {
	readonly code: string;
	readonly reason?: string;
}
const VALID: Verdict = { code: "NOT_GRANTED" };
const mismatch = (detail: string): Verdict => ({
	code: "RESOURCE_MISMATCH",
	reason: `The resource or its ancestry is malformed (${detail}).`,
});
const verdict = (decision: AuthorizationDecision): Verdict =>
	decision.code === "NOT_GRANTED"
		? { code: decision.code }
		: { code: decision.code, reason: decision.reason };

describe(`${SUITE}: grammar (RA-1 to RA-5, CS-1, CS-2)`, () => {
	test("recursive: true is accepted on a type with a parent and on a root type", () => {
		const nested = definePolicy(policyOf(NESTED) as never);
		expect(nested.resources.folder).toEqual({
			parent: "workspace",
			actions: ["read"],
			recursive: true,
		});
		const forest = definePolicy(policyOf(FOREST) as never);
		expect(forest.resources.folder).toEqual({ actions: ["read"], recursive: true });
		expect(Object.isFrozen(forest.resources.folder)).toBe(true);
	});

	test("any number of types on one path may be recursive (RA-4)", () => {
		const policy = definePolicy(
			policyOf({
				space: { actions: ["read"], recursive: true },
				folder: { parent: "space", actions: ["read"], recursive: true },
				document: { parent: "folder", actions: ["read"], recursive: true },
			}) as never,
		);
		expect(
			verdict(
				chain(policy, ref("document", "d2"), [
					ref("document", "d1"),
					ref("folder", "f2"),
					ref("folder", "f1"),
					ref("space", "s2"),
					ref("space", "s1"),
				]),
			),
		).toEqual(VALID);
	});

	for (const [label, value] of [
		["false", false],
		["the string true", "true"],
		["1", 1],
		["0", 0],
		["null", null],
		["an object", {}],
		["an array", [true]],
	] as const)
		test(`recursive: ${label} is MALFORMED_RESOURCE at the resource (RA-1)`, () => {
			const resources = { ...FOREST, folder: { actions: ["read"], recursive: value } };
			expect(refusal(policyOf(resources))).toEqual({
				code: "MALFORMED_RESOURCE",
				message: 'Invalid Rolebook policy: resource definition is malformed (resource "folder")',
				location: { resource: "folder" },
			});
		});

	test("a self parent is a cycle, with or without the flag (RA-2)", () => {
		for (const recursive of [undefined, true]) {
			const folder = {
				parent: "folder",
				actions: ["read"],
				...(recursive ? { recursive } : {}),
			};
			expect(refusal(policyOf({ folder }))).toEqual({
				code: "MALFORMED_RESOURCE",
				message: 'Invalid Rolebook policy: resource parents contain a cycle (resource "folder")',
				location: { resource: "folder" },
			});
		}
	});

	test("the parent graph is still acyclic and at most 16 types long (RA-3)", () => {
		const longest: Resources = { t0: { actions: ["read"], recursive: true } };
		for (let index = 1; index <= 16; index += 1)
			longest[`t${index}`] = { parent: `t${index - 1}`, actions: ["read"], recursive: true };
		expect(() => definePolicy(policyOf(longest) as never)).not.toThrow();
		longest.t17 = { parent: "t16", actions: ["read"], recursive: true };
		expect(refusal(policyOf(longest))).toEqual({
			code: "MALFORMED_RESOURCE",
			message:
				'Invalid Rolebook policy: resource parent chain exceeds the ancestry limit (resource "t17")',
			location: { resource: "t17" },
		});
	});

	test("every other key stays refused, including repeat: self (RA-5)", () => {
		for (const extra of [{ repeat: "self" }, { recursion: true }, { Recursive: true }]) {
			const resources = { ...FOREST, folder: { actions: ["read"], ...extra } };
			expect(refusal(policyOf(resources)).message).toBe(
				'Invalid Rolebook policy: resource definition is malformed (resource "folder")',
			);
		}
	});

	test("a malformed flag is reported before a cycle elsewhere (CS-2)", () => {
		// `a` loops through `b`; `z` carries a bad flag and sorts last. Definitions are all
		// validated before any cycle test, so the flag is what Core reports.
		const resources = {
			a: { parent: "b", actions: ["read"] },
			b: { parent: "a", actions: ["read"] },
			z: { actions: ["read"], recursive: false },
		};
		expect(refusal(policyOf(resources)).location).toEqual({ resource: "z" });
	});

	test("an inherited or accessor flag is not an own data `true`", () => {
		const inherited = Object.create({ recursive: true }) as Record<string, unknown>;
		inherited.actions = ["read"];
		expect(refusal(policyOf({ folder: inherited as never })).code).toBe("MALFORMED_POLICY");
		const accessor = { actions: ["read"] };
		Object.defineProperty(accessor, "recursive", { enumerable: true, get: () => true });
		expect(refusal(policyOf({ folder: accessor as never })).code).toBe("MALFORMED_POLICY");
	});

	test("the TypeScript type admits only `true` (CS-1)", () => {
		const flagged: ResourceDefinition = { actions: ["read"], recursive: true };
		// @ts-expect-error `recursive` is the literal `true` or absent.
		const refused: ResourceDefinition = { actions: ["read"], recursive: false };
		const typed = definePolicy({
			resources: {
				folder: { actions: ["read"], recursive: true },
				document: { parent: "folder", actions: ["read"] },
			},
			roles: {
				viewer: { scope: "folder", rules: [{ effect: "allow", permission: "document:read" }] },
			},
		});
		const flag: true | undefined = typed.resources.folder.recursive;
		expect<unknown[]>([flagged.recursive, refused.recursive, flag]).toEqual([true, false, true]);
	});
});

describe(`${SUITE}: chain rule (RA-6 to RA-11, CS-3)`, () => {
	const nested = definePolicy(policyOf(NESTED) as never);
	const forest = definePolicy(policyOf(FOREST) as never);
	const doc = ref("document", "d1");

	const cases: readonly [string, RolebookPolicy, ResourceRef, ResourceRef[], Verdict][] = [
		["one folder", nested, doc, [...folders(1), ...ROOTS], VALID],
		["two nested folders", nested, doc, [...folders(2), ...ROOTS], VALID],
		[
			"a nested folder as the target",
			nested,
			ref("folder", "f9"),
			[...folders(2), ...ROOTS],
			VALID,
		],
		["14 folders: 16 ancestors (RA-11)", nested, doc, [...folders(14), ...ROOTS], VALID],
		[
			"15 folders: 17 ancestors, refused by count first",
			nested,
			doc,
			[...folders(15), ...ROOTS],
			mismatch("its ancestors are malformed"),
		],
		[
			"17 entries are refused by count before any entry is read",
			nested,
			doc,
			[ref("ghost", "g"), ...folders(16)],
			mismatch("its ancestors are malformed"),
		],
		[
			"a folder that is its own ancestor",
			nested,
			ref("folder", "f0"),
			[...folders(1), ...ROOTS],
			mismatch("ancestor 0 repeats a resource"),
		],
		[
			"a folder repeated later in the run",
			nested,
			doc,
			[ref("folder", "f1"), ref("folder", "f2"), ref("folder", "f1"), ...ROOTS],
			mismatch("ancestor 2 repeats a resource"),
		],
		[
			"a type test fails before the repeat test (RA-7)",
			nested,
			ref("folder", "f1"),
			[ref("document", "f1"), ...ROOTS],
			mismatch("ancestor 0 is not the declared parent type"),
		],
		[
			"a run that stops at a folder whose type declares a parent (RA-8)",
			nested,
			doc,
			folders(2),
			mismatch("its ancestry stops before the root"),
		],
		[
			"a type interleaved inside the run",
			nested,
			doc,
			[ref("folder", "f1"), ref("workspace", "w1"), ref("folder", "f2"), ref("organization", "o1")],
			mismatch("ancestor 2 is not the declared parent type"),
		],
		[
			"an undeclared ancestor type",
			nested,
			doc,
			[ref("folder", "f1"), ref("ghost", "g1"), ...ROOTS],
			mismatch("ancestor 1 is not the declared parent type"),
		],
		[
			"a non-recursive type repeated",
			nested,
			doc,
			[ref("folder", "f1"), ref("workspace", "w2"), ...ROOTS],
			mismatch("ancestor 2 is not the declared parent type"),
		],
		[
			"a non-recursive target type repeated",
			nested,
			doc,
			[ref("document", "d0"), ...folders(1), ...ROOTS],
			mismatch("ancestor 0 is not the declared parent type"),
		],
		[
			"equal ids under different types are different resources (RA-9)",
			nested,
			ref("document", "x"),
			[ref("folder", "x"), ref("workspace", "x"), ref("organization", "x")],
			VALID,
		],
		[
			"a repeat across the type boundary is still compared by (type, id)",
			nested,
			ref("folder", "x"),
			[ref("folder", "y"), ref("workspace", "x"), ref("organization", "x")],
			VALID,
		],
		["a forest root folder with no ancestors", forest, ref("folder", "f1"), [], VALID],
		["a forest chain may end at any folder", forest, doc, folders(3), VALID],
		["a forest document directly under one folder", forest, doc, folders(1), VALID],
		[
			"a forest document with no folder stops before the root",
			forest,
			doc,
			[],
			mismatch("its ancestry stops before the root"),
		],
		["a forest run of 16 folders", forest, doc, folders(16), VALID],
		[
			"a forest run of 17 folders",
			forest,
			doc,
			folders(17),
			mismatch("its ancestors are malformed"),
		],
	];
	for (const [label, policy, resource, ancestors, expected] of cases)
		test(label, () => expect(verdict(chain(policy, resource, ancestors))).toEqual(expected));

	test("an undeclared resource type is INVALID_REQUEST before its chain is read", () => {
		const decision = createAuthorizer(nested).check({
			subject: { type: "user", id: "probe" },
			assignments: [],
			permission: "ghost:read",
			resource: { ref: ref("ghost", "g"), ancestors: folders(20), attributes: {} },
		});
		expect(verdict(decision)).toEqual({
			code: "INVALID_REQUEST",
			reason: "The requested permission is not declared by this policy.",
		});
	});
});

describe(`${SUITE}: reach, and only literal scopes (RA-17 to RA-19)`, () => {
	const policy = definePolicy({
		resources: {
			folder: { actions: ["read", "update"], recursive: true },
			document: { parent: "folder", actions: ["read"] },
		},
		roles: {
			folder_editor: {
				scope: "folder",
				rules: [
					{ effect: "allow", permission: "folder:*" },
					{ effect: "allow", permission: "document:read" },
				],
			},
			folder_blocked: {
				scope: "folder",
				rules: [{ effect: "deny", permission: "document:read" }],
			},
		},
	});
	const alice = { type: "user", id: "alice" };
	const at = (role: "folder_editor" | "folder_blocked", id: string, appliesTo: string) => ({
		subject: alice,
		role,
		scope: { resource: ref("folder", id), appliesTo: appliesTo as "self" | "descendants" },
	});
	const decide = (
		assignments: ReturnType<typeof at>[],
		permission: "folder:update" | "document:read",
		resource: ResourceRef,
		ancestors: ResourceRef[],
	) =>
		createAuthorizer(policy)
			.bind({ subject: alice, assignments })
			.check({ permission, resource: { ref: resource, ancestors, attributes: {} } });

	test("a descendants grant on a folder reaches nested folders and their documents (RA-18)", () => {
		const grant = [at("folder_editor", "top", "descendants")];
		const top = [ref("folder", "top")];
		const nestedFolder = decide(grant, "folder:update", ref("folder", "mid"), top);
		expect(nestedFolder.code).toBe("ALLOWED");
		expect(nestedFolder.matched).toEqual({
			effect: "allow",
			role: "folder_editor",
			permission: "folder:*",
		});
		const document = decide(grant, "document:read", ref("document", "d"), [
			ref("folder", "low"),
			ref("folder", "mid"),
			ref("folder", "top"),
		]);
		expect(document.code).toBe("ALLOWED");
	});

	test("a self grant names exactly one folder", () => {
		const grant = [at("folder_editor", "top", "self")];
		const top = [ref("folder", "top")];
		expect(decide(grant, "folder:update", ref("folder", "top"), []).code).toBe("ALLOWED");
		expect(decide(grant, "folder:update", ref("folder", "mid"), top).code).toBe("NOT_GRANTED");
	});

	test("a deny on a middle folder beats an allow from above", () => {
		const assignments = [
			at("folder_editor", "top", "descendants"),
			at("folder_blocked", "mid", "descendants"),
		];
		const ancestors = [ref("folder", "low"), ref("folder", "mid"), ref("folder", "top")];
		expect(decide(assignments, "document:read", ref("document", "d"), ancestors).code).toBe(
			"EXPLICIT_DENY",
		);
	});

	test("no scope projection: a grant on a folder outside the supplied chain never applies (RA-17)", () => {
		const grant = [at("folder_editor", "elsewhere", "descendants")];
		const ancestors = [ref("folder", "mid"), ref("folder", "top")];
		expect(decide(grant, "document:read", ref("document", "d"), ancestors).code).toBe(
			"NOT_GRANTED",
		);
	});

	test("Core cannot detect a dropped middle folder: completeness is the caller's (RA-19)", () => {
		const assignments = [
			at("folder_editor", "top", "descendants"),
			at("folder_blocked", "mid", "descendants"),
		];
		// The complete chain is low -> mid -> top. Dropping `mid` is still a well-formed chain in a
		// forest, and its deny is not seen. This is why Sharing refuses recursive types (CS-7).
		const truncated = [ref("folder", "low"), ref("folder", "top")];
		expect(decide(assignments, "document:read", ref("document", "d"), truncated).code).toBe(
			"ALLOWED",
		);
	});
});

describe(`${SUITE}: compatibility (RA-14 to RA-16, CS-4 to CS-6)`, () => {
	/** Today's chain rule, copied from Core before the extension; the oracle for RA-14. */
	function previousChainRule(
		resources: Resources,
		resource: ResourceRef,
		ancestors: readonly ResourceRef[],
	): Verdict {
		if (!Object.hasOwn(resources, resource.type))
			return {
				code: "INVALID_REQUEST",
				reason: "The requested permission is not declared by this policy.",
			};
		if (ancestors.length > 16) return mismatch("its ancestors are malformed");
		let childType = resource.type;
		for (const [index, ancestor] of ancestors.entries()) {
			if (ancestor.type !== resources[childType]?.parent)
				return mismatch(`ancestor ${index} is not the declared parent type`);
			childType = ancestor.type;
		}
		return resources[childType]?.parent === undefined
			? VALID
			: mismatch("its ancestry stops before the root");
	}

	const unflagged = (resources: Resources): Resources =>
		Object.fromEntries(
			Object.entries(resources).map(([type, { recursive: _flag, ...rest }]) => [type, rest]),
		);

	test("without a recursive type, every chain of up to four ancestors is judged exactly as before (RA-14)", () => {
		const resources = unflagged(NESTED);
		const policy = definePolicy(policyOf(resources) as never);
		// Two ids per type, so repeated references are among the chains; plus an undeclared type.
		const alphabet = [...Object.keys(resources), "ghost"].flatMap((type) => [
			ref(type, "x"),
			ref(type, "y"),
		]);
		let chains: ResourceRef[][] = [[]];
		let all: ResourceRef[][] = [[]];
		for (let length = 1; length <= 4; length += 1) {
			chains = chains.flatMap((prefix) => alphabet.map((entry) => [...prefix, entry]));
			all = all.concat(chains);
		}
		let compared = 0;
		for (const resource of alphabet)
			for (const ancestors of all) {
				const actual = verdict(chain(policy, resource, ancestors));
				const expected = previousChainRule(resources, resource, ancestors);
				if (JSON.stringify(actual) !== JSON.stringify(expected))
					throw new Error(
						`${JSON.stringify([resource, ancestors])}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`,
					);
				compared += 1;
			}
		expect(compared).toBe(alphabet.length * all.length);
		expect(compared).toBe(10 * 11_111);
	});

	test("the repeat wording never appears without a recursive type (RA-14)", () => {
		const policy = definePolicy(policyOf(unflagged(NESTED)) as never);
		const repeated = [ref("folder", "f"), ref("workspace", "w"), ref("organization", "o")];
		expect(verdict(chain(policy, ref("folder", "f"), repeated))).toEqual(
			mismatch("ancestor 0 is not the declared parent type"),
		);
	});

	test("every chain that becomes acceptable needs the flag (RA-15)", () => {
		const flagged = definePolicy(policyOf(NESTED) as never);
		const base = definePolicy(policyOf(unflagged(NESTED)) as never);
		const nestedChain = [...folders(2), ...ROOTS];
		expect(verdict(chain(flagged, ref("document", "d"), nestedChain))).toEqual(VALID);
		expect(verdict(chain(base, ref("document", "d"), nestedChain))).toEqual(
			mismatch("ancestor 1 is not the declared parent type"),
		);
	});

	test("absent stays absent: an unflagged policy serializes to the same bytes (CS-4.1)", () => {
		const policy = definePolicy(policyOf(unflagged(NESTED)) as never);
		expect(Object.hasOwn(policy.resources.folder ?? {}, "recursive")).toBe(false);
		const bytes = canonicalPolicyJson(policy);
		expect(bytes).not.toContain("recursive");
		expect(bytes).toBe(
			'{"resources":{"document":{"actions":["read","update"],"parent":"folder"},' +
				'"folder":{"actions":["read"],"parent":"workspace"},"organization":{"actions":["read"]},' +
				'"workspace":{"actions":["read"],"parent":"organization"}},"roles":{' +
				'"document_viewer":{"rules":[{"effect":"allow","permission":"document:*"}],"scope":"document"},' +
				'"folder_viewer":{"rules":[{"effect":"allow","permission":"folder:*"}],"scope":"folder"},' +
				'"organization_viewer":{"rules":[{"effect":"allow","permission":"organization:*"}],"scope":"organization"},' +
				'"workspace_viewer":{"rules":[{"effect":"allow","permission":"workspace:*"}],"scope":"workspace"}}}',
		);
	});

	test("the golden vector of CS-4.3 and its digest", () => {
		const folderForest = definePolicy({
			version: "a71-folder-forest",
			resources: {
				folder: { actions: ["read"], recursive: true },
				document: { parent: "folder", actions: ["read"] },
			},
			roles: {
				folder_viewer: {
					scope: "folder",
					rules: [
						{ effect: "allow", permission: "folder:read" },
						{ effect: "allow", permission: "document:read" },
					],
				},
			},
		});
		// Copied from the contract, section 2.6 CS-4.3, joined without its display line breaks.
		const golden =
			'{"resources":{"document":{"actions":["read"],"parent":"folder"},' +
			'"folder":{"actions":["read"],"recursive":true}},"roles":{"folder_viewer":{"rules":' +
			'[{"effect":"allow","permission":"folder:read"},' +
			'{"effect":"allow","permission":"document:read"}],"scope":"folder"}}}';
		const bytes = canonicalPolicyJson(folderForest);
		expect(bytes).toBe(golden);
		// The policy-store digest (`sha256:` + hex of the canonical JSON) of those bytes.
		const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
		expect(digest(bytes)).toBe(digest(golden));
		expect(digest(golden)).toBe(GOLDEN_DIGEST);
	});

	test("turning the flag on or off changes the bytes and the diff (CS-4.2, CS-5)", () => {
		const off = definePolicy(policyOf(unflagged(FOREST)) as never);
		const on = definePolicy(policyOf(FOREST) as never);
		expect(canonicalPolicyJson(off)).not.toBe(canonicalPolicyJson(on));
		const enable = diffPolicies(off, on);
		expect(enable).toEqual({
			identical: false,
			resources: {
				added: [],
				removed: [],
				changed: [
					{
						resourceType: "folder",
						actionsAdded: [],
						actionsRemoved: [],
						recursive: { to: true },
					},
				],
			},
			roles: { added: [], removed: [], changed: [] },
		});
		expect(diffPolicies(on, off).resources.changed).toEqual([
			{
				resourceType: "folder",
				actionsAdded: [],
				actionsRemoved: [],
				recursive: { from: true },
			},
		]);
		expect(Object.isFrozen(enable.resources.changed[0]?.recursive)).toBe(true);
		expect(diffPolicies(on, on)).toEqual({
			identical: true,
			resources: { added: [], removed: [], changed: [] },
			roles: { added: [], removed: [], changed: [] },
		});
	});

	test("a diff without a flag change keeps its old shape (CS-5)", () => {
		const before = definePolicy(policyOf(FOREST) as never);
		const after = definePolicy(
			policyOf({ ...FOREST, document: { actions: ["read", "write"] } }) as never,
		);
		const [change] = diffPolicies(before, after).resources.changed;
		expect(change).toEqual({
			resourceType: "document",
			actionsAdded: ["write"],
			actionsRemoved: [],
			parent: { from: "folder" },
		});
		expect(Object.keys(change ?? {})).toEqual([
			"resourceType",
			"actionsAdded",
			"actionsRemoved",
			"parent",
		]);
	});

	test("a parent change and a flag change are reported together", () => {
		const before = definePolicy(policyOf(unflagged(NESTED)) as never);
		const after = definePolicy(
			policyOf({
				...NESTED,
				folder: { actions: ["read"], recursive: true },
				workspace: { actions: ["read"] },
			}) as never,
		);
		const changed = diffPolicies(before, after).resources.changed;
		expect(changed.find((entry) => entry.resourceType === "folder")).toEqual({
			resourceType: "folder",
			actionsAdded: [],
			actionsRemoved: [],
			parent: { from: "workspace" },
			recursive: { to: true },
		});
	});

	test("role scope checks answer the same for a recursive policy and its unflagged base (CS-6)", () => {
		const types = Object.keys(NESTED);
		for (const scope of types)
			for (const target of types) {
				const rules = [{ effect: "allow", permission: `${target}:read` }];
				const roleOver = (resources: Resources) => ({
					resources,
					roles: { probe: { scope, rules } },
				});
				const compiles = (resources: Resources) => {
					try {
						definePolicy(roleOver(resources) as never);
						return true;
					} catch {
						return false;
					}
				};
				expect({ scope, target, flagged: compiles(NESTED) }).toEqual({
					scope,
					target,
					flagged: compiles(unflagged(NESTED)),
				});
			}
	});

	test("the authoring entry point accepts and refuses exactly as definePolicy does", () => {
		const schema = defineFactSchema({
			format: "rolebook-fact-schema",
			version: 1,
			id: "recursive-ancestry",
			facts: {},
		});
		const accepted = compileWithSchema(policyOf(FOREST), schema);
		expect(accepted.ok).toBe(true);
		if (accepted.ok) expect(accepted.policy.resources.folder?.recursive).toBe(true);
		const refused = analyzePolicy(
			policyOf({ ...FOREST, folder: { actions: ["read"], recursive: false } }),
			schema,
		);
		expect(refused.ok).toBe(false);
		expect(refused.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["INVALID_POLICY"]);
	});
});

/**
 * SHA-256 (hex) of the hand-derived golden canonical JSON of CS-4.3, taken over the literal text
 * above, not over Core output. A policy store reports it as `sha256:<this>`.
 */
const GOLDEN_DIGEST = "6485ade90e09a1aa3c454e485f823678503b4133dff3dcce21d18de1b7486679";
