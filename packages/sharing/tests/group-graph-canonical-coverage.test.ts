import { describe, expect, test } from "bun:test";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import { qualifySnapshotPrincipal, readState } from "../src/access.js";
import type { GroupLineageUnavailableCause } from "../src/group-graph-resolver.js";
import {
	applyGraphSnapshotPrincipal,
	attachGraphSnapshotDecision,
	canonicalParentSetRevision,
	contributingDirectEncoding,
	defineGroupGraphCommands,
	encodeDirectTeamIds,
	factsForLineage,
	fenceSubjectLineage,
	graphSnapshotDecision,
	groupGraphControlConfigurationIdentity,
	GROUP_LINEAGE_FACT_TYPE,
	GROUP_MEMBER_FACT_TYPE,
	HierarchyUnavailableError,
	isStructuralGraphFault,
	isUnqualifiedGraphSnapshot,
	lineageUnavailableReason,
	markUnqualifiedGraphSnapshot,
	membershipReadTarget,
	noteGraphAdapterRead,
	structuralGraphCorrupt,
	type GroupGraphProjectionIdentity,
} from "../src/internal/transaction-runtime.js";
import type { TenantPrincipal, TransactionalAuthorizationFact } from "../src/types.js";
import { PROFILE_ID, profile, t, TENANT } from "./group-graph-fixture.js";

const actor: ResourceRef = { type: "user", id: "ada" };
const actions = {
	activate: "tenant_admin:graph_activate",
	link: "tenant_admin:graph_link",
	unlink: "tenant_admin:graph_unlink",
	repairUnlink: "tenant_admin:graph_repair_unlink",
	heightRepair: "tenant_admin:graph_height_repair",
	release: "tenant_admin:graph_release",
} as const;

const projection: GroupGraphProjectionIdentity = {
	engine: "sqlite",
	factType: "rolebook.sqlite.local-projection.v1",
	source: "canonical-coverage",
	groupSubjectTypes: ["team", "org", "org"],
};

function policy() {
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
				rules: (Object.values(actions) as string[]).map((permission) => ({
					effect: "allow" as const,
					permission,
				})) as never,
			},
		},
	});
}

function commands(
	factPaths: readonly string[],
	factTypes: readonly string[],
	providerIds: readonly string[],
) {
	return defineGroupGraphCommands(policy(), {
		bootstrapType: "tenant_admin",
		actions,
		controlBindingId: "control-binding",
		normalBindingId: "graph-binding",
		providers: providerIds.map((id) => ({
			id,
			graphIndependent: true as const,
			factPaths,
			factTypes,
		})),
	});
}

function resolved(witness: readonly [string, string]) {
	const [left, right] = witness;
	return {
		ok: true as const,
		graph: "active" as const,
		direct: [t("a")],
		groups: [t("a"), t("b")],
		nodes: [
			{
				group: t("a"),
				witness: left,
				direct: true,
				contributingDirect: [t("a")],
				longestUp: 0,
			},
			{
				group: t("b"),
				witness: right,
				direct: false,
				contributingDirect: [t("a")],
				longestUp: 1,
			},
		],
		maxDepth: 1,
	};
}

function lineageInput(resolution: ReturnType<typeof resolved>) {
	return {
		tenantId: TENANT,
		subject: actor,
		profileId: profile.profileId,
		groupType: "team",
		graphToken: "4",
		resolution,
	};
}

function fact(type: string, group?: ResourceRef): TransactionalAuthorizationFact {
	return {
		type,
		tenantId: TENANT,
		subject: actor,
		values: { marker: type },
		...(group ? { group } : {}),
	};
}

describe("group graph canonical coverage", () => {
	test("configuration identity sorts providers and changes when an action binding changes", () => {
		const forward = groupGraphControlConfigurationIdentity({
			profileId: PROFILE_ID,
			teamType: "team",
			identityStability: "registry_incarnation",
			commands: commands(["z", "a", "a"], ["zeta", "alpha"], ["m", "a", "a"]),
			projection,
		});
		const reversed = groupGraphControlConfigurationIdentity({
			profileId: PROFILE_ID,
			teamType: "team",
			identityStability: "registry_incarnation",
			commands: commands(["a", "a", "z"], ["alpha", "zeta"], ["a", "m", "a"]),
			projection: { ...projection, groupSubjectTypes: ["org", "team", "org"] },
		});
		expect(forward).toBe(reversed);
		expect(forward).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(forward.length).toBe(71);
		const bound = groupGraphControlConfigurationIdentity({
			profileId: PROFILE_ID,
			teamType: "team",
			identityStability: "registry_incarnation",
			commands: commands(["a", "z"], ["alpha"], ["local"]),
			projection,
		});
		const relinked = groupGraphControlConfigurationIdentity({
			profileId: PROFILE_ID,
			teamType: "team",
			identityStability: "registry_incarnation",
			commands: defineGroupGraphCommands(policy(), {
				bootstrapType: "tenant_admin",
				actions: { ...actions, link: actions.unlink, unlink: actions.link },
				controlBindingId: "control-binding",
				normalBindingId: "graph-binding",
				providers: [
					{ id: "local", graphIndependent: true, factPaths: ["a", "z"], factTypes: ["alpha"] },
				],
			}),
			projection,
		});
		expect(relinked).not.toBe(bound);
		expect(relinked).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	test("parent-set revisions accept positive int64 text, bigint, and safe integers", () => {
		const max = 9223372036854775807n;
		expect(canonicalParentSetRevision("1")).toBe("1");
		expect(canonicalParentSetRevision(max.toString())).toBe(max.toString());
		expect(canonicalParentSetRevision("0")).toBeNull();
		expect(canonicalParentSetRevision("01")).toBeNull();
		expect(canonicalParentSetRevision((max + 1n).toString())).toBeNull();
		expect(canonicalParentSetRevision(1n)).toBe("1");
		expect(canonicalParentSetRevision(max)).toBe(max.toString());
		expect(canonicalParentSetRevision(0n)).toBeNull();
		expect(canonicalParentSetRevision(-1n)).toBeNull();
		expect(canonicalParentSetRevision(max + 1n)).toBeNull();
		expect(canonicalParentSetRevision(2)).toBe("2");
		expect(canonicalParentSetRevision(Number.MAX_SAFE_INTEGER)).toBe(
			String(Number.MAX_SAFE_INTEGER),
		);
		expect(canonicalParentSetRevision(0)).toBeNull();
		expect(canonicalParentSetRevision(-3)).toBeNull();
		expect(canonicalParentSetRevision(1.5)).toBeNull();
		expect(canonicalParentSetRevision(Number.MAX_SAFE_INTEGER + 1)).toBeNull();
		expect(canonicalParentSetRevision(null)).toBeNull();
		expect(canonicalParentSetRevision(undefined)).toBeNull();
		expect(canonicalParentSetRevision({ value: "1" })).toBeNull();
	});

	test("only structuralGraphCorrupt brands a graph_corrupt error", () => {
		const cause = new Error("decoded node was null");
		const branded = structuralGraphCorrupt(cause);
		const bare = structuralGraphCorrupt();
		const plain = new HierarchyUnavailableError("graph_corrupt");
		expect(branded).toBeInstanceOf(HierarchyUnavailableError);
		expect(branded.reason).toBe("graph_corrupt");
		expect(branded.cause).toBe(cause);
		expect(bare.cause).toBeUndefined();
		expect(isStructuralGraphFault(branded)).toBe(true);
		expect(isStructuralGraphFault(bare)).toBe(true);
		expect(branded).not.toBe(bare);
		expect(isStructuralGraphFault(plain)).toBe(false);
		expect(isStructuralGraphFault(new HierarchyUnavailableError("budget"))).toBe(false);
		expect(isStructuralGraphFault("graph_corrupt")).toBe(false);
		expect(lineageUnavailableReason("graph_corrupt")).toBe("graph_corrupt");
	});

	test("lineage facts fence a matching snapshot, conflict a different one, and refuse malformed evidence", () => {
		const current = resolved(["1", "2"]);
		const facts = factsForLineage(lineageInput(current));
		const lineage = facts[0];
		const member = facts[1];
		if (!lineage || !member) throw new Error("lineage facts missing");
		expect(lineage.type).toBe(GROUP_LINEAGE_FACT_TYPE);
		expect(member.type).toBe(GROUP_MEMBER_FACT_TYPE);
		expect(contributingDirectEncoding(lineage, t("b"))).toBe(encodeDirectTeamIds(["a"]));
		expect(contributingDirectEncoding(lineage, { type: "user", id: "b" })).toBeUndefined();
		expect(contributingDirectEncoding(lineage, t("missing"))).toBeUndefined();
		expect(contributingDirectEncoding(member, t("a"))).toBeUndefined();
		const fence = (
			presented: readonly TransactionalAuthorizationFact[],
			resolution: ReturnType<typeof resolved> | { ok: false; cause: GroupLineageUnavailableCause },
			patch: { profileId?: string; graphToken?: string } = {},
		) =>
			fenceSubjectLineage({
				tenantId: TENANT,
				subject: actor,
				facts: presented,
				profileId: patch.profileId ?? profile.profileId,
				groupType: "team",
				graphToken: patch.graphToken ?? "4",
				resolution,
			});
		expect(fence(facts, current)).toEqual({ status: "ok" });
		expect(fence(facts, resolved(["9", "2"]))).toEqual({ status: "conflict" });
		expect(fence(facts, current, { profileId: "other_profile" })).toEqual({
			status: "unavailable",
			reason: "profile_mismatch",
		});
		const broken = (field: "direct" | "lineage") => [
			{ ...lineage, values: { ...lineage.values, [field]: "{" } },
			...facts.slice(1),
		];
		expect(fence(broken("direct"), current)).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		expect(fence(broken("lineage"), current)).toEqual({
			status: "unavailable",
			reason: "lineage_invalid",
		});
		const causes = [
			"profile_unbound",
			"graph_quarantined",
			"graph_corrupt",
			"principal_cap",
			"registry_unavailable",
			"lineage_invalid",
			"budget",
		] as const satisfies readonly GroupLineageUnavailableCause[];
		for (const cause of causes) {
			expect(fence([], { ok: false, cause })).toEqual({
				status: "unavailable",
				reason: lineageUnavailableReason(cause),
			});
		}
	});

	test("a snapshot replaces team groups, keeps non-team principals, and drops stale team facts", () => {
		const subject = actor;
		const design = t("design");
		const platform = t("platform");
		const ops = { type: "org", id: "ops" };
		const ghost = t("ghost");
		const decision = {
			teamType: "team",
			groups: [subject, design, platform],
			facts: [fact("snapshot")],
		};
		const snapshot = { token: "coverage" };
		attachGraphSnapshotDecision(snapshot, decision);
		expect(graphSnapshotDecision(snapshot)).toEqual(decision);
		expect(graphSnapshotDecision({ token: "other" })).toBeUndefined();
		const principal: TenantPrincipal = {
			eligible: true,
			subject,
			tenantScope: { type: "tenant", id: TENANT },
			assignments: [],
			groups: [ghost, design, ops],
			authorizationFacts: [
				fact(GROUP_LINEAGE_FACT_TYPE),
				fact(GROUP_MEMBER_FACT_TYPE, design),
				fact("custom", ghost),
				fact("custom", design),
				fact("custom", ops),
				fact("plain"),
			],
		};
		const replaced = applyGraphSnapshotPrincipal(principal, decision);
		// ROLEBOOK-111: only the directory lineage joins the actor. A stale same-type hint (ghost) is
		// dropped, and nothing outside `groups` is added.
		expect(replaced.groups).toEqual([ops, design, platform]);
		expect(replaced.authorizationFacts).toEqual([
			fact("custom", design),
			fact("custom", ops),
			fact("plain"),
			fact("snapshot"),
		]);
		const teamSubject = t("design");
		const emptied = applyGraphSnapshotPrincipal(
			{
				eligible: true,
				subject: teamSubject,
				tenantScope: { type: "tenant", id: TENANT },
				assignments: [],
				group: true,
				authorizationFacts: [fact("custom", ghost)],
			},
			{ teamType: "team", groups: [teamSubject], facts: [] },
		);
		expect(emptied.groups).toBeUndefined();
		expect(emptied.authorizationFacts).toEqual([]);
		expect(emptied.subject).toEqual(teamSubject);
		const fromEmpty = applyGraphSnapshotPrincipal(
			{
				eligible: true,
				subject,
				tenantScope: { type: "tenant", id: TENANT },
				assignments: [],
				groups: [],
				authorizationFacts: [fact("plain"), fact("custom", ops)],
			},
			{ teamType: "team", groups: [design], facts: [fact("snapshot")] },
		);
		expect(fromEmpty.eligible).toBe(true);
		expect(fromEmpty.assignments).toEqual([]);
		expect(fromEmpty.groups).toEqual([design]);
		expect(fromEmpty.authorizationFacts).toEqual([
			fact("plain"),
			fact("custom", ops),
			fact("snapshot"),
		]);
		// 64 directory teams plus one non-team group yields 65 effective groups -> principal_cap.
		const sixtyFour = Array.from({ length: 64 }, (_, index) =>
			t(`g-${String(index).padStart(2, "0")}`),
		);
		expect(() =>
			applyGraphSnapshotPrincipal(
				{ ...principal, groups: [ops] },
				{ teamType: "team", groups: sixtyFour, facts: [] },
			),
		).toThrow(new HierarchyUnavailableError("principal_cap"));
		// 64 directory teams with zero non-team groups stays within the cap.
		expect(
			applyGraphSnapshotPrincipal(
				{ ...principal, groups: [t("stale")] },
				{ teamType: "team", groups: sixtyFour, facts: [] },
			).groups,
		).toHaveLength(64);
	});

	test("a changeRole/revokeMember read marks its member as a row target on that exact input", async () => {
		const member = t("contractors");
		const seen: { target: ReturnType<typeof membershipReadTarget>; principals: unknown }[] = [];
		const configuration = {
			adapter: {
				async readAccess(input: { readonly requestingPrincipals?: readonly ResourceRef[] }) {
					seen.push({
						target: membershipReadTarget(input),
						principals: input.requestingPrincipals,
					});
					return undefined;
				},
			},
		} as unknown as Parameters<typeof readState>[2];
		const principal: TenantPrincipal = {
			eligible: true,
			subject: actor,
			tenantScope: { type: "tenant", id: TENANT },
			assignments: [],
		};
		const context = { tenantId: TENANT, actor };
		const resource = { type: "document", id: "doc-1" };
		await readState(context, resource, configuration, principal, member);
		await readState(context, resource, configuration, principal);
		await readState(context, resource, configuration, principal, member, { projection: false });
		const tooMany: TenantPrincipal = {
			...principal,
			groups: Array.from({ length: 64 }, (_, index) => t(`g${index}`)),
		};
		await readState(context, resource, configuration, tooMany, member);
		expect(seen).toEqual([
			{ target: member, principals: [actor, member] },
			{ target: undefined, principals: [actor] },
			// An unprojected Sharing read (describe/explain) still qualifies its actor at the read point.
			{ target: "all", principals: undefined },
			// A write read too large to project is read unprojected, and still qualifies its actor.
			{ target: "all", principals: undefined },
		]);
		expect(membershipReadTarget({})).toBeUndefined();
		const plainSnapshot = {};
		expect(isUnqualifiedGraphSnapshot(plainSnapshot)).toBe(false);
		markUnqualifiedGraphSnapshot(plainSnapshot);
		expect(isUnqualifiedGraphSnapshot(plainSnapshot)).toBe(true);
		expect(graphSnapshotDecision(plainSnapshot)).toBeUndefined();
		// Outside a read scope, `noteGraphAdapterRead()` is a no-op; inside `readState`, a graph
		// adapter whose returned snapshot was copied (losing its WeakMap decision) is marked
		// unqualified so `qualifySnapshotPrincipal` fails closed.
		noteGraphAdapterRead();
		const copiedConfig = {
			adapter: {
				async readAccess() {
					noteGraphAdapterRead();
					return {
						tenantId: TENANT,
						resourceId: resource.id,
						resource: { ref: resource, roles: [], attributes: {} },
						resourceVersion: "v1",
						sharingRevision: "1",
						ownership: { owner: actor, version: "1" },
						memberships: [],
					};
				},
			},
		} as unknown as Parameters<typeof readState>[2];
		const copiedState = await readState(context, resource, copiedConfig, principal);
		expect(copiedState).toBeDefined();
		expect(isUnqualifiedGraphSnapshot(copiedState as object)).toBe(true);
		expect(() =>
			qualifySnapshotPrincipal(principal, copiedState as NonNullable<typeof copiedState>),
		).toThrow(new HierarchyUnavailableError("lineage_invalid"));
	});
});
