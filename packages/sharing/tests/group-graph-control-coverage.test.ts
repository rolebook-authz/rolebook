import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	canonicalValueJson,
	createAuthorizer,
	definePolicy,
	trustedResource,
	type ResourceRef,
	type RolebookPolicy,
} from "@rolebook/core";
import {
	assertGraphIndependentControl,
	bindGroupGraphControl,
	decideGroupGraphAction,
	defineGroupGraphCommands,
	groupGraphControlConfigurationIdentity,
	GROUP_GRAPH_BOOTSTRAP_ACTIONS,
	GROUP_LINEAGE_FACT_TYPE,
	HierarchyUnavailableError,
	sameCommittedAdmission,
	sameGraphControlBinding,
	type GroupGraphAdmissionRow,
	type GroupGraphCommands,
	type HierarchyAdmissionRow,
	type HierarchyBootstrapRow,
	type QualifiedTenantPolicyIdentity,
} from "../src/internal/transaction-runtime.js";
import { PROFILE_ID, profile, TENANT } from "./group-graph-fixture.js";

const actor = Object.freeze({ type: "user", id: "ada" });
const admin = Object.freeze({ type: "tenant_admin", id: "root" });
const org = Object.freeze({ type: "org", id: "labs" });

const actions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

function controlPolicy(
	rules: readonly { readonly permission: string; readonly where?: unknown }[] = [
		{ permission: "tenant_admin:graph_activate" },
	],
) {
	return definePolicy({
		resources: {
			tenant_admin: {
				actions: [
					"graph_activate",
					"graph_link",
					"graph_unlink",
					"graph_repair_unlink",
					"graph_height_repair",
					"graph_release",
				],
			},
		},
		roles: {
			control: {
				scope: "tenant_admin",
				rules: rules.map((rule) => ({ effect: "allow" as const, ...rule })) as never,
			},
		},
	});
}

function compiled(
	policy: RolebookPolicy = controlPolicy(
		GROUP_GRAPH_BOOTSTRAP_ACTIONS.map((name) => ({ permission: actions[name] })),
	),
	providers: readonly {
		readonly id: string;
		readonly graphIndependent: boolean;
		readonly factPaths: readonly string[];
		readonly factTypes: readonly string[];
	}[] = [{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] }],
	binding: { readonly control?: string; readonly normal?: string } = {},
) {
	return defineGroupGraphCommands(policy, {
		bootstrapType: "tenant_admin",
		actions,
		controlBindingId: binding.control ?? "control-binding",
		normalBindingId: binding.normal ?? "graph-binding",
		providers,
	});
}

function resolution(extra: { readonly groups?: readonly ResourceRef[] } = {}) {
	const groups = extra.groups ?? [];
	return {
		principal: {
			eligible: true as const,
			subject: actor,
			tenantScope: { type: "tenant", id: TENANT },
			assignments: [
				{
					subject: actor,
					role: "control",
					scope: { resource: admin, appliesTo: "self" as const },
				},
			],
			groups,
			authorizationFacts: [
				{ type: "local", tenantId: TENANT, subject: actor, values: { member: "yes" } },
				...groups.map((group) => ({
					type: "local",
					tenantId: TENANT,
					subject: actor,
					values: { member: "yes" },
					group,
				})),
			],
		},
		authority: "complete-local-projection" as const,
		expiryDependencies: [],
		revisions: [{ domain: "identityProjection" as const, scope: TENANT, revision: "1" }],
	};
}

function row(incarnation = "inc-1", ancestors: readonly ResourceRef[] = []): HierarchyBootstrapRow {
	return {
		resource: trustedResource(admin, ancestors),
		version: "1",
		incarnation,
	};
}

function controlInput(commands: GroupGraphCommands, patch: Record<string, unknown> = {}) {
	return {
		commands,
		tenantId: TENANT,
		actor,
		authority: { type: admin.type, id: admin.id, incarnation: "inc-1" },
		row: row(),
		resolution: resolution(),
		groupType: "team",
		...patch,
	};
}

const DIGEST = `sha256:${"ab".repeat(32)}`;
const POLICY_STORE = '["app","rolebook"]';

function admission(patch: Partial<HierarchyAdmissionRow> = {}): HierarchyAdmissionRow {
	return {
		tenantId: TENANT,
		state: "active",
		resumes: null,
		lifecycleGeneration: "1",
		authorityEpoch: "2",
		protocolFloor: 1,
		protectedBatchReceiptFloor: 2,
		configurationGeneration: "6",
		policyGeneration: "3",
		tenantRolesRevision: "4",
		enrolledTypes: ["project", "folder"],
		inheritingTypes: ["project", "folder"],
		bootstrap: { type: admin.type, id: admin.id, incarnation: "inc-1" },
		bootstrapDescriptorDigest: DIGEST,
		receiptBootstrapDigest: DIGEST,
		membershipRevision: "5",
		receiptDigest: "sha256:receipt",
		quarantine: null,
		policyIssuer: { policyStoreId: POLICY_STORE, controlProfileId: PROFILE_ID },
		activeDigest: DIGEST,
		catalogGeneration: "1",
		...patch,
	};
}

/** The first-party SQLite local projection for `main.identity_projection`. */
const projection = Object.freeze({
	engine: "sqlite" as const,
	factType: "rolebook.sqlite.local-projection.v1",
	source: createHash("sha256")
		.update(canonicalValueJson({ table: '"main"."identity_projection"' }))
		.digest("hex"),
	groupSubjectTypes: Object.freeze(["team"]),
});
const domain = Object.freeze({
	teamType: "team",
	identityStability: "registry_incarnation" as const,
	projection,
});

const identity: QualifiedTenantPolicyIdentity = {
	policyStoreId: POLICY_STORE,
	activeGeneration: "1",
	activeDigest: DIGEST,
	catalogGeneration: "1",
	controlProfileId: PROFILE_ID,
	tenantRolesRevision: "0",
};

const integrity = {
	descriptorDigest: DIGEST,
	profileId: PROFILE_ID,
	policyStoreId: POLICY_STORE,
	resourceType: admin.type,
};

function graphAdmission(patch: Partial<GroupGraphAdmissionRow> = {}): GroupGraphAdmissionRow {
	return {
		tenantId: TENANT,
		profileId: PROFILE_ID,
		teamType: "team",
		state: "active",
		lifecycleGeneration: "0",
		lockToken: "1",
		structuralAllocator: "0",
		bootstrapDescriptor: DIGEST,
		identityStability: "registry_incarnation",
		control: {
			bootstrapType: admin.type,
			bootstrapId: admin.id,
			bootstrapIncarnation: "inc-1",
			policyStoreId: POLICY_STORE,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			configurationId: groupGraphControlConfigurationIdentity({
				profileId: PROFILE_ID,
				teamType: domain.teamType,
				identityStability: domain.identityStability,
				commands: compiled(),
				projection,
			}),
		},
		...patch,
	};
}

describe("group graph control coverage", () => {
	test("compiles builtin and declared fact paths, including nested conditions", () => {
		expect(GROUP_GRAPH_BOOTSTRAP_ACTIONS).toEqual([
			"activate",
			"link",
			"unlink",
			"repairUnlink",
			"heightRepair",
			"release",
		]);
		const policy = controlPolicy([
			...GROUP_GRAPH_BOOTSTRAP_ACTIONS.map((name) => ({ permission: actions[name] })),
			{
				permission: "tenant_admin:graph_link",
				where: {
					all: [
						{ fact: "subject.id", operator: "equals", value: "ada" },
						{
							any: [
								{ fact: "subject.department", operator: "equals", value: { fact: "resource.id" } },
							],
						},
					],
				},
			},
			{
				permission: "tenant_admin:graph_unlink",
				where: { not: { fact: "subject.type", operator: "equals", value: "team" } },
			},
		]);
		const commands = defineGroupGraphCommands(policy, {
			bootstrapType: "tenant_admin",
			actions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: [
				{
					id: "hr",
					graphIndependent: true,
					factPaths: ["subject.department"],
					factTypes: ["hr.member"],
				},
			],
		});
		expect(commands.actions.link).toBe(actions.link);
		expect(commands.controlBindingId).not.toBe(commands.normalBindingId);
	});

	test("accepts an omitted provider list when every condition is a builtin fact", () => {
		const commands = defineGroupGraphCommands(controlPolicy(), {
			bootstrapType: "tenant_admin",
			actions,
			controlBindingId: "control-binding",
			normalBindingId: "graph-binding",
			providers: undefined,
		} as never);
		expect(commands.bootstrapType).toBe("tenant_admin");
	});

	test("refuses a control policy that depends on the graph or is not concrete", () => {
		const rejects = (run: () => void, message: string) => expect(run).toThrow(message);
		rejects(
			() => compiled(controlPolicy(), [], { control: "same", normal: "same" }),
			"control binding",
		);
		rejects(
			() => compiled(controlPolicy(), [], { control: "", normal: "graph-binding" }),
			"opaque",
		);
		rejects(
			() =>
				defineGroupGraphCommands(controlPolicy(), {
					bootstrapType: "missing",
					actions,
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				}),
			"bootstrap type",
		);
		rejects(
			() =>
				defineGroupGraphCommands(controlPolicy(), {
					bootstrapType: "tenant_admin",
					actions: { ...actions, link: actions.activate },
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				}),
			"distinct",
		);
		rejects(
			() =>
				defineGroupGraphCommands(controlPolicy(), {
					bootstrapType: "tenant_admin",
					actions: undefined,
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				} as never),
			"missing",
		);
		rejects(
			() =>
				compiled(controlPolicy([{ permission: "tenant_admin:*" }]), [
					{ id: "local", graphIndependent: true, factPaths: [], factTypes: ["local"] },
				]),
			"wildcard",
		);
		rejects(
			() =>
				defineGroupGraphCommands(controlPolicy(), {
					bootstrapType: "tenant_admin",
					actions: { ...actions, activate: "project:read" },
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				}),
			"tenant_admin permission",
		);
		rejects(
			() =>
				defineGroupGraphCommands(controlPolicy(), {
					bootstrapType: "tenant_admin",
					actions: { ...actions, activate: "tenant_admin:missing" },
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				}),
			"undeclared action",
		);
		rejects(
			() =>
				defineGroupGraphCommands(controlPolicy(), {
					bootstrapType: "tenant_admin",
					actions: { ...actions, activate: "tenant_admin:" },
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				}),
			"concrete",
		);
		rejects(
			() =>
				compiled(controlPolicy(), [
					{ id: "graph", graphIndependent: false, factPaths: [], factTypes: ["local"] },
				]),
			"graph-independent",
		);
		rejects(
			() =>
				compiled(controlPolicy(), [
					{
						id: "graph",
						graphIndependent: true,
						factPaths: [],
						factTypes: [GROUP_LINEAGE_FACT_TYPE],
					},
				]),
			"lineage fact",
		);
		rejects(
			() =>
				compiled(controlPolicy(), [
					{
						id: "graph",
						graphIndependent: true,
						factPaths: ["subject.groupLineage"],
						factTypes: ["local"],
					},
				]),
			"subject.groupLineage",
		);
		rejects(
			() =>
				compiled(
					controlPolicy([
						{
							permission: "tenant_admin:graph_link",
							where: { fact: "subject.department", operator: "equals", value: "design" },
						},
					]),
				),
			"not declared",
		);
		const base = controlPolicy();
		const malformed = (where: unknown) => () =>
			defineGroupGraphCommands(
				{
					...base,
					roles: {
						control: {
							scope: "tenant_admin",
							rules: [{ effect: "allow", permission: actions.link, where }],
						},
					},
				} as RolebookPolicy,
				{
					bootstrapType: "tenant_admin",
					actions,
					controlBindingId: "control-binding",
					normalBindingId: "graph-binding",
					providers: [],
				},
			);
		rejects(malformed({ fact: "subject.id", operator: "equals", value: { fact: 1 } }), "malformed");
		rejects(malformed({ all: "nope" }), "malformed");
		rejects(malformed({ nope: true }), "malformed");
	});

	test("compares the admission fields a command must see unchanged", () => {
		const before = admission();
		expect(sameCommittedAdmission(undefined, undefined)).toBe(true);
		expect(sameCommittedAdmission(undefined, before)).toBe(false);
		expect(sameCommittedAdmission(before, undefined)).toBe(false);
		expect(sameCommittedAdmission(before, "malformed")).toBe(false);
		expect(sameCommittedAdmission(before, before)).toBe(true);
		expect(sameCommittedAdmission(before, admission({ protocolFloor: 2 }))).toBe(false);
		expect(
			sameCommittedAdmission(before, admission({ enrolledTypes: ["folder", "project"] })),
		).toBe(false);
		expect(sameCommittedAdmission(before, admission({ state: "quarantined" }))).toBe(false);
		expect(
			sameCommittedAdmission(
				before,
				admission({
					policyIssuer: { policyStoreId: '["other","rolebook"]', controlProfileId: PROFILE_ID },
				}),
			),
		).toBe(false);
		expect(
			sameCommittedAdmission(
				before,
				admission({ policyIssuer: { policyStoreId: POLICY_STORE, controlProfileId: "other" } }),
			),
		).toBe(false);
		expect(
			sameCommittedAdmission(
				before,
				admission({ bootstrap: { type: admin.type, id: admin.id, incarnation: "other" } }),
			),
		).toBe(false);
		expect(sameCommittedAdmission(before, admission({ activeDigest: "sha256:other" }))).toBe(false);
		expect(sameCommittedAdmission(before, admission({ catalogGeneration: "2" }))).toBe(false);
		expect(sameCommittedAdmission(before, admission({ inheritingTypes: [] }))).toBe(true);
	});

	test("a graph-independent projection may carry another group, and a graph fact is unavailable", () => {
		const policy = controlPolicy(
			GROUP_GRAPH_BOOTSTRAP_ACTIONS.map((name) => ({ permission: actions[name] })),
		);
		const commands = compiled(policy);
		const authorizer = createAuthorizer(policy);
		assertGraphIndependentControl(
			controlInput(commands, { resolution: resolution({ groups: [org] }) }),
		);
		const allowed = decideGroupGraphAction({
			...controlInput(commands, { resolution: resolution({ groups: [org] }) }),
			authorizer,
			action: "link",
		});
		expect(allowed.allowed).toBe(true);
		expect(allowed.matched?.role).toBe("control");

		const lineage = resolution();
		lineage.principal.authorizationFacts.push({
			type: GROUP_LINEAGE_FACT_TYPE,
			tenantId: TENANT,
			subject: actor,
			values: { profileId: profile.profileId },
		} as never);
		expect(() =>
			assertGraphIndependentControl(controlInput(commands, { resolution: lineage })),
		).toThrow(HierarchyUnavailableError);
	});

	test("refuses a control projection that is not the current bootstrap row", () => {
		const commands = compiled();
		const unavailable = (patch: Record<string, unknown>, reason: string) =>
			expect(() => assertGraphIndependentControl(controlInput(commands, patch))).toThrow(reason);
		unavailable({ row: undefined }, "Hierarchy unavailable: corrupt");
		unavailable(
			{ authority: { type: "other", id: admin.id, incarnation: "inc-1" } },
			"Hierarchy unavailable: corrupt",
		);
		unavailable({ row: row("other-incarnation") }, "Hierarchy unavailable: corrupt");
		unavailable(
			{ row: row("inc-1", [{ type: "organization", id: "org_1" }]) },
			"Hierarchy unavailable: corrupt",
		);
		unavailable({ resolution: undefined }, "Hierarchy unavailable: identity_unavailable");
		unavailable(
			{
				resolution: {
					...resolution(),
					authority: "remote",
					revisions: [{ domain: "identityProjection", scope: TENANT, revision: "1" }],
				},
			},
			"Hierarchy unavailable: identity_unavailable",
		);
		unavailable(
			{ resolution: { ...resolution(), revisions: [] } },
			"Hierarchy unavailable: identity_unavailable",
		);
		unavailable(
			{ resolution: { ...resolution(), revisions: "1" } },
			"Hierarchy unavailable: identity_unavailable",
		);
		unavailable(
			{
				resolution: {
					...resolution(),
					principal: { ...resolution().principal, eligible: false },
				},
			},
			"Hierarchy unavailable: identity_unavailable",
		);
		unavailable(
			{ resolution: resolution({ groups: [{ type: "team", id: "design" }] }) },
			"Hierarchy unavailable: identity_unavailable",
		);
		const unfenced = resolution();
		unfenced.principal.authorizationFacts.splice(0, 1);
		unavailable({ resolution: unfenced }, "Hierarchy unavailable: identity_unavailable");
		unavailable(
			{
				resolution: {
					...resolution(),
					revisions: [{ domain: "roles", scope: TENANT, revision: "1" }],
				},
			},
			"Hierarchy unavailable: identity_unavailable",
		);
	});

	test("compiles an inherited control rule and leaves an ordinary wildcard in the normal domain", () => {
		const resources = {
			tenant_admin: {
				actions: [
					"graph_activate",
					"graph_link",
					"graph_unlink",
					"graph_repair_unlink",
					"graph_height_repair",
					"graph_release",
				],
			},
			folder: { actions: ["read"] },
		};
		const childRules = GROUP_GRAPH_BOOTSTRAP_ACTIONS.filter((name) => name !== "link").map(
			(name) => ({ effect: "allow" as const, permission: actions[name] }),
		);
		const inherited = definePolicy({
			resources,
			roles: {
				parent: {
					scope: "tenant_admin",
					rules: [{ effect: "allow", permission: actions.link }],
				},
				child: { scope: "tenant_admin", inherits: ["parent"], rules: childRules },
				folder_owner: { scope: "folder", rules: [{ effect: "allow", permission: "folder:*" }] },
			},
		});
		expect(compiled(inherited).actions.link).toBe(actions.link);

		const lineageParent = definePolicy({
			resources,
			roles: {
				parent: {
					scope: "tenant_admin",
					rules: [
						{
							effect: "deny",
							permission: actions.link,
							where: { fact: "subject.groupLineage", operator: "equals", value: "x" },
						},
					],
				},
				child: { scope: "tenant_admin", inherits: ["parent"], rules: childRules },
			},
		});
		expect(() => compiled(lineageParent)).toThrow("subject.groupLineage");

		const wildcardParent = definePolicy({
			resources,
			roles: {
				parent: {
					scope: "tenant_admin",
					rules: [{ effect: "allow", permission: "tenant_admin:*" }],
				},
				child: { scope: "tenant_admin", inherits: ["parent"], rules: childRules },
			},
		});
		expect(() => compiled(wildcardParent)).toThrow("wildcard");

		const unknown = {
			resources,
			roles: {
				child: { scope: "tenant_admin", inherits: ["missing"], rules: childRules },
			},
		} as RolebookPolicy;
		expect(() => compiled(unknown)).toThrow("unknown role");
		const nonString = {
			resources,
			roles: {
				child: { scope: "tenant_admin", inherits: [1], rules: childRules },
			},
		} as unknown as RolebookPolicy;
		expect(() => compiled(nonString)).toThrow("unknown role");
	});

	test("binds prospective and committed control to the stored policy, profile, and protocol floor", () => {
		const policy = controlPolicy(
			GROUP_GRAPH_BOOTSTRAP_ACTIONS.map((name) => ({ permission: actions[name] })),
		);
		const commands = compiled(policy);
		const bind = (patch: Partial<Parameters<typeof bindGroupGraphControl>[0]> = {}) =>
			bindGroupGraphControl({
				integrity,
				identity,
				policy,
				captured: commands,
				admission: admission(),
				enrollmentMark: null,
				graph: graphAdmission(),
				row: row(),
				phase: "commit",
				action: "link",
				domain,
				...patch,
			});

		const committed = bind({ admission: admission({ protocolFloor: 2 }) });
		expect(committed.authority).toEqual({ type: admin.type, id: admin.id, incarnation: "inc-1" });
		expect(committed.binding).toEqual(graphAdmission().control);
		expect(committed.commands.actions).toEqual(commands.actions);
		expect(sameGraphControlBinding(graphAdmission(), committed.binding, DIGEST)).toBe(true);
		expect(sameGraphControlBinding(graphAdmission(), committed.binding, "sha256:other")).toBe(
			false,
		);

		const normalFloor = bind({ admission: admission({ protocolFloor: 1 }) });
		expect(normalFloor.binding.policyStoreId).toBe(POLICY_STORE);

		const prospective = bind({
			admission: undefined,
			enrollmentMark: null,
			graph: null,
			phase: "before",
			action: "activate",
		});
		expect(prospective.binding.normalBindingId).toBe("graph-binding");
		expect(prospective.binding.controlBindingId).not.toBe(prospective.binding.normalBindingId);

		const graphOnly = bind({ admission: undefined, enrollmentMark: null, graph: graphAdmission() });
		expect(graphOnly.row.incarnation).toBe("inc-1");

		const refuse = (patch: Partial<Parameters<typeof bindGroupGraphControl>[0]>, reason: string) =>
			expect(() => bind(patch)).toThrow(`Hierarchy unavailable: ${reason}`);
		refuse({ admission: admission({ protocolFloor: 3 }) }, "protocol_floor");
		refuse(
			{ identity: { ...identity, policyStoreId: '["other","rolebook"]' } },
			"policy_profile_mismatch",
		);
		refuse(
			{ identity: { ...identity, controlProfileId: "other-profile" } },
			"policy_profile_mismatch",
		);
		refuse(
			{ admission: admission({ bootstrapDescriptorDigest: "sha256:other" }) },
			"profile_mismatch",
		);
		refuse(
			{
				admission: admission({
					policyIssuer: { policyStoreId: '["other","rolebook"]', controlProfileId: PROFILE_ID },
				}),
			},
			"profile_mismatch",
		);
		refuse({ admission: undefined, enrollmentMark: "sticky" }, "corrupt");
		refuse({ row: undefined }, "corrupt");
		refuse({ row: row("inc-1", [{ type: "organization", id: "org_1" }]) }, "corrupt");
		refuse({ row: { ...row(), incarnation: "" } }, "corrupt");
		refuse({ integrity: { ...integrity, resourceType: "other" } }, "corrupt");
		refuse({ phase: "before", action: "activate", graph: graphAdmission() }, "profile_mismatch");
		refuse({ graph: null, phase: "commit", action: "link" }, "profile_unbound");
		refuse({ graph: graphAdmission({ profileId: "other_profile" }) }, "profile_mismatch");
		refuse(
			{
				graph: graphAdmission({
					control: { ...graphAdmission().control, normalBindingId: "other-binding" },
				}),
			},
			"profile_mismatch",
		);
		expect(() =>
			bind({
				policy: definePolicy({
					resources: { tenant_admin: { actions: ["graph_activate"] } },
					roles: {
						control: {
							scope: "tenant_admin",
							rules: [{ effect: "allow", permission: actions.activate }],
						},
					},
				}),
			}),
		).toThrow("Hierarchy unavailable: policy_incompatible");
		const trusted = compiled(policy);
		expect(() =>
			bind({
				captured: {
					...trusted,
					providers: [
						{ id: "graph", graphIndependent: false, factPaths: [], factTypes: ["local"] },
					],
				},
			}),
		).toThrow("Hierarchy unavailable: policy_incompatible");
	});
});
