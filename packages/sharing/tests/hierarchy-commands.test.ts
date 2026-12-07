import { describe, expect, test } from "bun:test";
import { createAuthorizer, definePolicy, trustedResource } from "@rolebook/core";
import {
	commandLocalProjectionIssuer,
	validateProtocol1IssuerFacts,
} from "../src/hierarchy-command-issuer.js";
import { exactExpiryMillis } from "../src/hierarchy-command-runner.js";
import {
	authorizeDelegableScope,
	decideBootstrapAction,
	defineHierarchyCommands,
	type HierarchyBootstrapAction,
	type HierarchyCommand,
	type HierarchyCommandsInput,
	hierarchyTypeGraph,
	PENDING_ACTOR_EVIDENCE,
	planHierarchyCommandChecks,
} from "../src/internal/transaction-runtime.js";

const tenantId = "tenant-a";
const actor = { type: "user", id: "admin" } as const;
const admin = { type: "tenant_admin", id: "root-authority" } as const;

const policy = definePolicy({
	resources: {
		tenant_admin: {
			actions: ["root_create", "root_place", "adopt", "enroll", "activate", "release", "repair"],
		},
		folder: {
			actions: ["read", "create", "delete", "move", "add", "remove"],
			recursive: true,
		},
		document: { parent: "folder", actions: ["read", "delete", "move"] },
	},
	roles: {
		tenant_operator: {
			scope: "tenant_admin",
			rules: [{ effect: "allow", permission: "tenant_admin:*" }],
		},
		tenant_blocked: {
			scope: "tenant_admin",
			rules: [{ effect: "deny", permission: "tenant_admin:root_create" }],
		},
		folder_manager: {
			scope: "folder",
			rules: [
				{ effect: "allow", permission: "folder:*" },
				{ effect: "allow", permission: "document:*" },
			],
		},
	},
});
const graph = hierarchyTypeGraph(policy.resources);

const valid: HierarchyCommandsInput = {
	bootstrap: {
		type: "tenant_admin",
		actions: {
			rootCreate: "tenant_admin:root_create",
			rootPlacement: "tenant_admin:root_place",
			enrollment: "tenant_admin:enroll",
			activation: "tenant_admin:activate",
			quarantineRelease: "tenant_admin:release",
			heightRepair: "tenant_admin:repair",
		},
	},
	types: {
		folder: {
			delete: "folder:delete",
			move: "folder:move",
			createChild: "folder:create",
			addChild: "folder:add",
			removeChild: "folder:remove",
		},
		document: { delete: "document:delete", move: "document:move" },
	},
};
const commands = defineHierarchyCommands(policy, graph, valid);

describe("defineHierarchyCommands", () => {
	const withAdoption = (adoption: string | undefined) =>
		defineHierarchyCommands(policy, graph, {
			...valid,
			bootstrap: { ...valid.bootstrap, actions: { ...valid.bootstrap.actions, adoption } },
		});
	test("adoption accepts a distinct declared bootstrap permission or an omitted value", () => {
		expect(withAdoption("tenant_admin:adopt").bootstrap.actions.adoption).toBe(
			"tenant_admin:adopt",
		);
		expect(Object.hasOwn(commands.bootstrap.actions, "adoption")).toBe(false);
		expect(withAdoption(undefined)).toEqual(commands);
	});
	test.each([
		["tenant_admin:unknown", "undeclared"],
		["tenant_admin:*", "concrete"],
		["folder:read", "must be a tenant_admin permission"],
		["tenant_admin:enroll", "distinct"],
	])("rejects adoption permission %s", (permission, message) => {
		expect(() => withAdoption(permission)).toThrow(message);
	});

	test("a command type whose parent type is not a command type is refused", () => {
		expect(() =>
			defineHierarchyCommands(policy, graph, {
				bootstrap: valid.bootstrap,
				types: { document: { delete: "document:delete", move: "document:move" } },
			} as HierarchyCommandsInput),
		).toThrow("parent type folder must also be a hierarchy command type");
	});

	test("accepts concrete declared actions and freezes the result", () => {
		expect(commands.bootstrap.actions.rootCreate).toBe("tenant_admin:root_create");
		expect(Object.isFrozen(commands.types)).toBe(true);
	});

	test.each([
		[
			"a wildcard",
			{
				...valid,
				types: { ...valid.types, document: { delete: "document:*", move: "document:move" } },
			},
			"concrete",
		],
		[
			"another type's permission",
			{
				...valid,
				types: { ...valid.types, document: { delete: "folder:delete", move: "document:move" } },
			},
			"must be a document permission",
		],
		[
			"an undeclared action",
			{
				...valid,
				types: { ...valid.types, document: { delete: "document:erase", move: "document:move" } },
			},
			"undeclared",
		],
		[
			"duplicate bootstrap actions",
			{
				...valid,
				bootstrap: {
					...valid.bootstrap,
					actions: { ...valid.bootstrap.actions, heightRepair: "tenant_admin:root_create" },
				},
			},
			"distinct",
		],
		[
			"a bootstrap type that is a hierarchy type",
			{ ...valid, bootstrap: { ...valid.bootstrap, type: "folder" } },
			"not be recursive",
		],
		[
			"a missing child action on a type with children",
			{
				...valid,
				types: { ...valid.types, folder: { delete: "folder:delete", move: "folder:move" } },
			},
			"folder.createChild is required",
		],
	] as const)("refuses %s", (_label, input, message) => {
		expect(() => defineHierarchyCommands(policy, graph, input as HierarchyCommandsInput)).toThrow(
			message,
		);
	});

	test("refuses a bootstrap type with a parent or one that parents a hierarchy type", () => {
		const parented = definePolicy({
			resources: {
				root: { actions: ["a", "b", "c", "d", "e", "f"] },
				folder: { parent: "root", actions: ["delete", "move", "create", "add", "remove"] },
			},
			roles: { r: { scope: "root", rules: [{ effect: "allow", permission: "root:a" }] } },
		});
		expect(() =>
			defineHierarchyCommands(parented, hierarchyTypeGraph(parented.resources), {
				bootstrap: {
					type: "root",
					actions: {
						rootCreate: "root:a",
						rootPlacement: "root:b",
						enrollment: "root:c",
						activation: "root:d",
						quarantineRelease: "root:e",
						heightRepair: "root:f",
					},
				},
				types: {
					folder: {
						delete: "folder:delete",
						move: "folder:move",
						createChild: "folder:create",
						addChild: "folder:add",
						removeChild: "folder:remove",
					},
				},
			}),
		).toThrow("ancestor type");
	});
});

describe("planHierarchyCommandChecks (closed action matrix)", () => {
	const folder = (id: string) => ({ type: "folder", id });
	const doc = { type: "document", id: "d" };
	// management.members per Sharing-configured type (the extra named boundary action).
	const membersOf = (type: string) =>
		type === "folder" ? "folder:read" : type === "document" ? "document:read" : undefined;
	const members = (at: { type: string; id: string }) => ({
		kind: "resource" as const,
		at,
		permission: `${at.type}:read`,
	});
	test.each([
		[
			"root create: rootCreate only",
			{ kind: "create", ref: folder("f1"), parent: null },
			[{ kind: "bootstrap", action: "rootCreate" }],
		],
		[
			"create under a parent: createChild + members(P)",
			{ kind: "create", ref: doc, parent: folder("f1") },
			[{ kind: "resource", at: folder("f1"), permission: "folder:create" }, members(folder("f1"))],
		],
		[
			"delete under a parent",
			{ kind: "delete", ref: doc, parent: folder("f1") },
			[
				{ kind: "resource", at: doc, permission: "document:delete" },
				members(doc),
				{ kind: "resource", at: folder("f1"), permission: "folder:remove" },
				members(folder("f1")),
			],
		],
		[
			"delete a root",
			{ kind: "delete", ref: folder("f1"), parent: null },
			[
				{ kind: "resource", at: folder("f1"), permission: "folder:delete" },
				members(folder("f1")),
				{ kind: "bootstrap", action: "rootPlacement" },
			],
		],
		[
			"move within a tree",
			{ kind: "move", ref: folder("m"), from: folder("a"), to: folder("b") },
			[
				{ kind: "resource", at: folder("m"), permission: "folder:move" },
				members(folder("m")),
				{ kind: "resource", at: folder("a"), permission: "folder:remove" },
				members(folder("a")),
				{ kind: "resource", at: folder("b"), permission: "folder:add" },
				members(folder("b")),
			],
		],
		[
			"move from the root",
			{ kind: "move", ref: folder("f2"), from: null, to: folder("f1") },
			[
				{ kind: "resource", at: folder("f2"), permission: "folder:move" },
				members(folder("f2")),
				{ kind: "bootstrap", action: "rootPlacement" },
				{ kind: "resource", at: folder("f1"), permission: "folder:add" },
				members(folder("f1")),
			],
		],
		[
			"move to the root",
			{ kind: "move", ref: folder("f2"), from: folder("f1"), to: null },
			[
				{ kind: "resource", at: folder("f2"), permission: "folder:move" },
				members(folder("f2")),
				{ kind: "resource", at: folder("f1"), permission: "folder:remove" },
				members(folder("f1")),
				{ kind: "bootstrap", action: "rootPlacement" },
			],
		],
	] as const)("%s", (_label, command, expected) => {
		expect(planHierarchyCommandChecks(commands, command as HierarchyCommand, membersOf)).toEqual(
			expected,
		);
	});

	test("an unconfigured type or a missing management.members is unavailable", () => {
		expect(() =>
			planHierarchyCommandChecks(
				commands,
				{ kind: "delete", ref: { type: "tenant_admin", id: "x" }, parent: null },
				membersOf,
			),
		).toThrow("policy_incompatible");
		expect(() =>
			planHierarchyCommandChecks(
				commands,
				{ kind: "create", ref: doc, parent: folder("f1") },
				() => undefined,
			),
		).toThrow("policy_incompatible");
		expect(() =>
			planHierarchyCommandChecks(
				commands,
				{ kind: "create", ref: doc, parent: folder("f1") },
				() => "folder:*",
			),
		).toThrow("policy_incompatible");
	});
});

describe("decideBootstrapAction", () => {
	const authorizer = createAuthorizer(policy);
	const row = { resource: trustedResource(admin), version: "1", incarnation: "inc-1" };
	const authority = { type: admin.type, id: admin.id, incarnation: "inc-1" };
	const resolution = (role: string, overrides: Record<string, unknown> = {}) =>
		({
			principal: {
				eligible: true,
				subject: actor,
				tenantScope: { type: "tenant", id: tenantId },
				assignments: [{ subject: actor, role, scope: { resource: admin, appliesTo: "self" } }],
				authorizationFacts: [{ type: "local", tenantId, subject: actor }],
			},
			authority: "complete-local-projection",
			expiryDependencies: [],
			revisions: [{ domain: "identityProjection", scope: tenantId, revision: "1" }],
			...overrides,
		}) as never;
	const decide = (
		action: HierarchyBootstrapAction,
		role: string,
		changes: Partial<Parameters<typeof decideBootstrapAction>[0]> = {},
	) =>
		decideBootstrapAction({
			authorizer,
			commands,
			tenantId,
			actor,
			authority,
			row,
			resolution: resolution(role),
			action,
			...changes,
		});

	test("a full Core decision on the bootstrap row from identity assignments only", () => {
		expect(decide("rootCreate", "tenant_operator").allowed).toBe(true);
		expect(decide("rootCreate", "folder_manager").allowed).toBe(false);
	});

	test("an identity deny wins through Core", () => {
		const both = resolution("tenant_operator") as unknown as {
			principal: { assignments: unknown[] };
		};
		both.principal.assignments.push({
			subject: actor,
			role: "tenant_blocked",
			scope: { resource: admin, appliesTo: "self" },
		});
		expect(decide("rootCreate", "", { resolution: both as never }).allowed).toBe(false);
		expect(decide("enrollment", "", { resolution: both as never }).allowed).toBe(true);
	});

	test("a missing, replaced or parented bootstrap row is tenant-level unavailable", () => {
		expect(() => decide("rootCreate", "tenant_operator", { row: undefined })).toThrow("corrupt");
		expect(() =>
			decide("rootCreate", "tenant_operator", { row: { ...row, incarnation: "inc-2" } }),
		).toThrow("corrupt");
		expect(() =>
			decide("rootCreate", "tenant_operator", {
				row: { ...row, resource: trustedResource(admin, [{ type: "folder", id: "f" }]) },
			}),
		).toThrow("corrupt");
	});

	test("anything but a complete local projection with an identity revision is unavailable", () => {
		expect(() =>
			decide("rootCreate", "", {
				resolution: resolution("tenant_operator", { authority: "remote" }),
			}),
		).toThrow("policy_incompatible");
		expect(() =>
			decide("rootCreate", "", { resolution: resolution("tenant_operator", { revisions: [] }) }),
		).toThrow("policy_incompatible");
	});
});

describe("validateProtocol1IssuerFacts (closed protocol-1 issuer)", () => {
	const issuer = commandLocalProjectionIssuer({
		engine: "postgres",
		factType: "rolebook.postgres.local-projection.v1",
		source: "s".repeat(64).replaceAll("s", "a"),
		fences: {
			lockEligibleSubjects: async () => true,
			revalidateAuthorizationFacts: async () => true,
		},
		groupSubjectTypes: ["team"],
	});
	const values = { source: issuer.source, revision: "3", fingerprint: "b".repeat(64) };
	const subject = { type: "user", id: "alice" };
	const team = { type: "team", id: "t1" };
	const fact = { type: issuer.factType, tenantId, subject, values };
	const principal = (facts: unknown[], groups = [team]) =>
		({
			eligible: true,
			subject,
			tenantScope: { type: "tenant", id: tenantId },
			assignments: [],
			groups,
			authorizationFacts: facts,
		}) as never;
	const revisions = [{ domain: "identityProjection" }];
	test("exact subject + one fact per direct group passes", () => {
		expect(() =>
			validateProtocol1IssuerFacts(
				issuer,
				tenantId,
				principal([fact, { ...fact, group: team }]),
				revisions,
			),
		).not.toThrow();
	});
	test.each([
		[
			"a foreign class with no graph/lineage/path keys",
			[fact, { ...fact, group: team }, { ...fact, type: "x.custom.v1" }],
		],
		["a missing group fact", [fact]],
		["a duplicate group fact", [fact, { ...fact, group: team }, { ...fact, group: team }]],
		[
			"another source",
			[
				{ ...fact, values: { ...values, source: "c".repeat(64) } },
				{ ...fact, group: team },
			],
		],
		[
			"a nested extra field",
			[
				{ ...fact, values: { ...values, provenance: "anything" } },
				{ ...fact, group: team },
			],
		],
		[
			"an extra top-level field",
			[
				{ ...fact, reportingLine: true },
				{ ...fact, group: team },
			],
		],
		[
			"another tenant",
			[
				{ ...fact, tenantId: "other" },
				{ ...fact, group: team },
			],
		],
	])("refuses %s", (_label, facts) => {
		expect(() =>
			validateProtocol1IssuerFacts(issuer, tenantId, principal(facts), revisions),
		).toThrow("identity_unavailable");
	});
	test("refuses an undeclared group type and a non-direct revision domain", () => {
		const robot = { type: "robot", id: "r" };
		expect(() =>
			validateProtocol1IssuerFacts(
				issuer,
				tenantId,
				principal([fact, { ...fact, group: robot }], [robot]),
				revisions,
			),
		).toThrow("identity_unavailable");
		expect(() =>
			validateProtocol1IssuerFacts(issuer, tenantId, principal([fact, { ...fact, group: team }]), [
				{ domain: "groupGraph" },
			]),
		).toThrow("identity_unavailable");
	});
});

describe("exactExpiryMillis (DS evidence precision gate)", () => {
	test("accepts canonical 3- or 6-digit UTC instants; the millisecond prefix is the gate", () => {
		expect(exactExpiryMillis("2026-11-13T10:00:00.123Z")).toBe(
			Date.parse("2026-11-13T10:00:00.123Z"),
		);
		expect(exactExpiryMillis("2026-11-13T10:00:00.123999Z")).toBe(
			Date.parse("2026-11-13T10:00:00.123Z"),
		);
		for (const bad of [
			"2026-11-13T10:00:00Z",
			"2026-11-13T10:00:00.1234Z",
			"2026-11-13T10:00:00.123+00:00",
			"2026-02-30T10:00:00.123Z",
			"0000-01-01T00:00:00.000Z",
		])
			expect(exactExpiryMillis(bad)).toBeUndefined();
	});
});

describe("DS delegable-scope integration stays fail-closed with pending evidence", () => {
	const base = {
		policy,
		graph,
		inheritingTypes: new Set(["folder", "document"]),
		tenantId,
		actor,
		ownershipRoleOf: () => undefined,
	};
	const evidence = (overrides: Record<string, unknown> = {}) => ({
		async readActorEvidence() {
			return {
				principals: [actor],
				identityAssignments: [],
				memberships: [],
				ownedTypes: [],
				complete: true,
				...overrides,
			} as never;
		},
	});
	const decide = (provider: ReturnType<typeof evidence>) =>
		authorizeDelegableScope({
			...base,
			roleName: "folder_manager",
			chainOfF: [{ type: "folder", id: "f" }],
			evidence: provider,
		});
	test("complete evidence: an unrestricted allow at or above F is allowed; none is forbidden", async () => {
		expect(
			await decide(
				evidence({
					identityAssignments: [
						{
							subject: actor,
							role: "folder_manager",
							scope: { resource: { type: "folder", id: "f" }, appliesTo: "descendants" },
						},
					],
				}),
			),
		).toBe("allowed");
		expect(await decide(evidence())).toBe("forbidden");
	});
	test("incomplete evidence is the closed DELEGATION_UNAVAILABLE (evidence_incomplete)", async () => {
		await expect(decide(evidence({ complete: false }))).rejects.toMatchObject({
			code: "DELEGATION_UNAVAILABLE",
			reason: "evidence_incomplete",
		});
	});
	test("pending evidence refuses with the closed code", async () => {
		await expect(
			authorizeDelegableScope({
				...base,
				roleName: "folder_manager",
				chainOfF: [{ type: "folder", id: "f" }],
				evidence: PENDING_ACTOR_EVIDENCE,
			}),
		).rejects.toMatchObject({ code: "DELEGATION_UNAVAILABLE", reason: "evidence_pending" });
	});
});
