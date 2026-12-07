/**
 * A qualified snapshot page fails as a whole when the graph is unhealthy.
 *
 * `withTeamLineage` has no `resolvePagePrincipal`, so its strict page is
 * `identity_evidence_missing` even while the graph is healthy. A page whose
 * identity is the local projection reads the graph inside the snapshot and
 * refuses every row with `graph_corrupt` once one closure is past the depth limit.
 */
import { afterAll, expect, test } from "bun:test";
import { definePolicy, type ResourceRef } from "@rolebook/core";
import {
	AccessListingUnavailableError,
	createHmacInvitationTokens,
	createSharing,
	defineSharing,
	HierarchyUnavailableError,
} from "@rolebook/sharing";
import { createSqliteSharingAdapter } from "@rolebook/sharing-sqlite";
import {
	type FrozenLineageHopCase,
	type FrozenRef,
	frozenLineageHopCases,
} from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-hop-cases.js";
import { LINEAGE_HOP_TENANT } from "./lineage-hop-proof.js";
import {
	closeLineageLabs,
	lineageInvitationKey,
	lineageOwner,
	openLineageLab,
} from "./lineage-lab.js";

const hops = frozenLineageHopCases();
const { four, five } = hops;
const tenant = LINEAGE_HOP_TENANT;
const subject: ResourceRef = four.subject;
const second = { type: "document" as const, id: "d2" };

afterAll(() => {
	closeLineageLabs();
});

function chain(entry: FrozenLineageHopCase): FrozenRef[] {
	const first = entry.lineage.parents[0];
	if (!first) throw new Error(`${entry.id} has no links`);
	return [first.child, ...entry.lineage.parents.map((link) => link.parent)];
}

async function settled(operation: Promise<unknown>): Promise<unknown> {
	try {
		return await operation;
	} catch (error) {
		return error;
	}
}

test("a qualified snapshot page fails whole when one graph is unhealthy", async () => {
	if (four.resource.type !== "document" || four.resource.id === second.id)
		throw new Error("fixture resource");
	const fifth = five.lineage.parents[4];
	if (!fifth) throw new Error("five-hop case has no fifth link");
	const lab = await openLineageLab({
		label: "a71-page",
		tenants: [tenant],
		teams: [...new Set(chain(five).map((group) => group.id))].map((id) => ({
			tenantId: tenant,
			id,
		})),
		members: four.lineage.direct.map((group) => ({
			tenantId: tenant,
			teamId: group.id,
			userId: subject.id,
		})),
		documents: [
			{ tenantId: tenant, id: four.resource.id },
			{ tenantId: tenant, id: second.id },
		],
		ancestors: four.ancestors.map((ancestor) => ({ type: ancestor.type, id: ancestor.id })),
		maxConnections: 4,
	});
	try {
		expect(await lab.activate(tenant)).toMatchObject({ status: "applied", effect: "activated" });
		for (const link of four.lineage.parents) {
			expect(await lab.link(tenant, link.child, link.parent)).toMatchObject({
				status: "applied",
				effect: "change",
			});
		}
		for (const [id, key] of [
			[four.resource.id, "page-grant-d1"],
			[second.id, "page-grant-d2"],
		] as const) {
			expect(
				await lab.sharing.forTenant({ tenantId: tenant, actor: lineageOwner }).execute({
					kind: "grantRole",
					resource: { type: "document", id },
					subject: four.assignment.subject,
					role: "document_viewer",
					idempotencyKey: key,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		}

		const pageIdentity = {
			async resolvePrincipal(): Promise<never> {
				throw new Error("qualified pages resolve inside the snapshot");
			},
			async matchesInvitationRecipient() {
				return false;
			},
		};
		const pageAdapter = createSqliteSharingAdapter({
			executor: lab.executor,
			resource: lab.descriptor,
			lockEligibleSubjects: lab.projection.lockEligibleSubjects,
			readEligibleSubjects: lab.projection.readEligibleSubjects,
			pageIdentity: { source: pageIdentity, resolver: lab.projection.identity },
			groupGraph: lab.graphOption,
		});
		const qualified = createSharing({
			definition: defineSharing({
				policy: definePolicy(hops.policy as never),
				resources: {
					document: {
						adapter: pageAdapter,
						ownershipRole: "document_owner",
						memberRoles: { document_viewer: "document_viewer" },
						actions: { read: "document:read" },
						management: {
							members: "document:manage_members",
							invitations: "document:manage_members",
							ownership: "document:manage_members",
						},
					},
				},
			}),
			identity: pageIdentity,
			invitationTokens: createHmacInvitationTokens(lineageInvitationKey),
			mutationBackoffMs: () => 0,
		});
		const listed = await qualified
			.forTenant({ tenantId: tenant, actor: subject })
			.listAccessible({ type: "document", action: "read", limit: 10 });
		expect(listed.resources.map((entry) => entry.resource.id).sort()).toEqual([
			four.resource.id,
			second.id,
		]);

		const wrapper = await settled(
			lab.sharing
				.forTenant({ tenantId: tenant, actor: subject })
				.listAccessible({ type: "document", action: "read", limit: 10 }),
		);
		expect(wrapper).toBeInstanceOf(AccessListingUnavailableError);
		expect(wrapper).toMatchObject({ reason: "identity_evidence_missing" });
		expect(wrapper).not.toBeInstanceOf(HierarchyUnavailableError);

		await lab.plantEdge(tenant, fifth.child, fifth.parent);
		const failed = await settled(
			qualified
				.forTenant({ tenantId: tenant, actor: subject })
				.listAccessible({ type: "document", action: "read", limit: 10 }),
		);
		expect(failed).toBeInstanceOf(HierarchyUnavailableError);
		expect(failed).toMatchObject({ reason: "graph_corrupt" });
		expect(failed).not.toHaveProperty("resources");
		expect(failed).not.toBeInstanceOf(AccessListingUnavailableError);
	} finally {
		await lab.close();
	}
});
