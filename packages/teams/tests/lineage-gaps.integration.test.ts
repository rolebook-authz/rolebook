/**
 * Related accepted lineage gaps on the same public SQLite worker path as the four- and five-hop
 * cases: unequal diamonds, the 64/65 principal union, and same team ids in two tenants.
 * These cases are not part of the delegated acceptance credit.
 */
import { afterAll, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { HierarchyUnavailableError } from "@rolebook/sharing";
import { capabilityStatus } from "../../sharing-testkit/prototypes/relationship-acceptance/capabilities.js";
import { frozenLineageGapCases } from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-gap-cases.js";
import { frozenLineageHopCases } from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-hop-cases.js";
import { closeLineageLabs, lineageControl, lineageOwner, openLineageLab } from "./lineage-lab.js";

const gaps = frozenLineageGapCases();
const ancestors = frozenLineageHopCases().four.ancestors.map((ancestor) => ({
	type: ancestor.type,
	id: ancestor.id,
}));
const subject: ResourceRef = { type: "user", id: "alice" };

afterAll(() => {
	closeLineageLabs();
});

function refText(ref: { readonly type: string; readonly id: string }): string {
	return `${ref.type}:${ref.id}`;
}

async function settled(operation: Promise<unknown>): Promise<unknown> {
	try {
		return await operation;
	} catch (error) {
		return error;
	}
}

test("an unequal diamond keeps the long side at four and refuses the fifth without the short allow", async () => {
	expect(capabilityStatus("sharing.group-lineage/1")).toBe("delegated");
	const within = gaps.diamondWithin;
	const past = gaps.diamondPast;
	expect(within.expected).toEqual({ allowed: true, code: "ALLOWED" });
	expect(past.expected).toEqual({ unavailable: "lineage_depth_exceeded" });
	expect(within.direct.map(refText)).toEqual(["team:c0"]);
	expect(past.direct.map(refText)).toEqual(["team:c0"]);
	expect(within.parents.map((link) => `${link.child.id}->${link.parent.id}`)).toEqual([
		"c0->c1",
		"c1->c2",
		"c2->c3",
		"c3->top",
		"c0->top",
	]);
	expect(past.parents.map((link) => `${link.child.id}->${link.parent.id}`)).toEqual([
		"c0->c1",
		"c1->c2",
		"c2->c3",
		"c3->c4",
		"c4->top",
		"c0->top",
	]);
	expect(ancestors.map(refText)).toEqual(["folder:f1", "workspace:w1", "organization:o1"]);

	const accepted = await openLineageLab({
		label: "diamond-within",
		tenants: [within.tenant],
		teams: within.groups.map((group) => ({ tenantId: within.tenant, id: group.id })),
		members: within.direct.map((group) => ({
			tenantId: within.tenant,
			teamId: group.id,
			userId: subject.id,
		})),
		documents: [{ tenantId: within.tenant, id: within.resource.id }],
		ancestors,
	});
	try {
		expect(await accepted.activate(within.tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		for (const link of within.parents) {
			expect(await accepted.link(within.tenant, link.child, link.parent)).toMatchObject({
				status: "applied",
				effect: "change",
			});
		}
		const resolved = await accepted.resolve(within.tenant, subject);
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.maxDepth).toBe(4);
		expect(resolved.groups.map(refText)).toEqual([
			"team:c0",
			"team:c1",
			"team:c2",
			"team:c3",
			"team:top",
		]);
		expect(
			await accepted.sharing.forTenant({ tenantId: within.tenant, actor: lineageOwner }).execute({
				kind: "grantRole",
				resource: within.resource,
				subject: within.grant.subject,
				role: within.grant.role,
				idempotencyKey: "diamond-within-grant",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		const decision = await accepted.sharing
			.forTenant({ tenantId: within.tenant, actor: subject })
			.authorize({ resource: within.resource, action: "read" });
		expect(decision.allowed).toBe(true);
		expect(decision.decision?.matched).toMatchObject({
			effect: "allow",
			role: "document_viewer",
			via: { type: "team", id: "top" },
		});
	} finally {
		await accepted.close();
	}

	const refused = await openLineageLab({
		label: "diamond-past",
		tenants: [past.tenant],
		teams: past.groups.map((group) => ({ tenantId: past.tenant, id: group.id })),
		members: past.direct.map((group) => ({
			tenantId: past.tenant,
			teamId: group.id,
			userId: subject.id,
		})),
		documents: [{ tenantId: past.tenant, id: past.resource.id }],
		ancestors,
	});
	try {
		expect(await refused.activate(past.tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const exceeding = past.parents[4];
		const short = past.parents[5];
		if (!exceeding || !short) throw new Error("past diamond is missing a link");
		for (const link of past.parents.slice(0, 4)) {
			expect(await refused.link(past.tenant, link.child, link.parent)).toMatchObject({
				status: "applied",
				effect: "change",
			});
		}
		expect(await refused.link(past.tenant, short.child, short.parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(await refused.link(past.tenant, exceeding.child, exceeding.parent)).toMatchObject({
			status: "refused",
			refusal: "depth_limit",
		});
		expect(
			await refused.sharing.forTenant({ tenantId: past.tenant, actor: lineageOwner }).execute({
				kind: "grantRole",
				resource: past.resource,
				subject: past.grant.subject,
				role: past.grant.role,
				idempotencyKey: "diamond-past-grant",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		const shortDecision = await refused.sharing
			.forTenant({ tenantId: past.tenant, actor: subject })
			.authorize({ resource: past.resource, action: "read" });
		expect(shortDecision.allowed).toBe(true);
		expect(shortDecision.decision?.matched?.via).toEqual({ type: "team", id: "top" });
		await refused.plantEdge(past.tenant, exceeding.child, exceeding.parent);
		const invalid = await refused.resolve(past.tenant, subject);
		expect(invalid.ok).toBe(false);
		if (invalid.ok) return;
		expect(invalid.cause).toBe("graph_corrupt");
		expect(invalid.finding?.kind).toBe("depth_exceeded");
		const read = await settled(
			refused.sharing
				.forTenant({ tenantId: past.tenant, actor: subject })
				.authorize({ resource: past.resource, action: "read" }),
		);
		expect(read).toBeInstanceOf(HierarchyUnavailableError);
		expect(read).toMatchObject({ reason: "graph_corrupt" });
		expect(read).not.toHaveProperty("allowed", true);
	} finally {
		await refused.close();
	}
});

test("64 distinct groups are kept and a 65th direct group is not truncated to an allow", async () => {
	const accepted = gaps.principals64;
	const refused = gaps.principals65;
	expect(accepted.expected).toEqual({ allowed: true, code: "ALLOWED" });
	expect(refused.expected).toEqual({ unavailable: "principal_cap" });
	expect(accepted.parents).toEqual([]);
	expect(refused.parents).toEqual([]);
	const duplicate = accepted.memberships.filter((group) => group.id === "g05");
	expect(duplicate).toHaveLength(2);
	expect(new Set(accepted.memberships.map((group) => group.id)).size).toBe(64);

	const lab = await openLineageLab({
		label: "principals-64",
		tenants: [accepted.tenant],
		teams: accepted.groups.map((group) => ({ tenantId: accepted.tenant, id: group.id })),
		members: [...new Set(accepted.memberships.map((group) => group.id))].map((teamId) => ({
			tenantId: accepted.tenant,
			teamId,
			userId: subject.id,
		})),
		documents: [{ tenantId: accepted.tenant, id: accepted.resource.id }],
		ancestors,
	});
	try {
		expect(await lab.activate(accepted.tenant)).toMatchObject({
			status: "applied",
			effect: "activated",
		});
		const resolved = await lab.resolve(accepted.tenant, subject);
		expect(resolved.ok).toBe(true);
		if (!resolved.ok) return;
		expect(resolved.groups).toHaveLength(64);
		expect(resolved.groups.map((group) => group.id)).toEqual(
			accepted.groups.map((group) => group.id),
		);
		expect(
			await lab.sharing.forTenant({ tenantId: accepted.tenant, actor: lineageOwner }).execute({
				kind: "grantRole",
				resource: accepted.resource,
				subject: accepted.grant.subject,
				role: accepted.grant.role,
				idempotencyKey: "principals-64-grant",
			}),
		).toMatchObject({ ok: true, code: "APPLIED" });
		const decision = await lab.sharing
			.forTenant({ tenantId: accepted.tenant, actor: subject })
			.authorize({ resource: accepted.resource, action: "read" });
		expect(decision.allowed).toBe(true);
		expect(decision.decision?.matched).toMatchObject({
			role: "document_viewer",
			via: accepted.grant.subject,
		});

		await lab.executor.query(
			`INSERT INTO team (tenant_id, id, incarnation) VALUES (?, 'g64', '1')`,
			[refused.tenant],
		);
		await lab.executor.query(
			`INSERT INTO team_member (tenant_id, team_id, user_id) VALUES (?, 'g64', ?)`,
			[refused.tenant, subject.id],
		);
		const overflow = await settled(lab.resolve(refused.tenant, subject));
		expect(overflow).toBeInstanceOf(HierarchyUnavailableError);
		expect(overflow).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
		const read = await settled(
			lab.sharing
				.forTenant({ tenantId: refused.tenant, actor: subject })
				.authorize({ resource: refused.resource, action: "read" }),
		);
		expect(read).toBeInstanceOf(HierarchyUnavailableError);
		expect(read).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "principal_cap" });
		expect(read).not.toHaveProperty("allowed", true);
		expect(await lab.graphState(refused.tenant)).toBe("active");
	} finally {
		await lab.close();
	}
});

test("the same team ids in two tenants do not share parent links", async () => {
	const left = "iso-a";
	const right = "iso-b";
	const child: ResourceRef = { type: "team", id: "g0" };
	const parent: ResourceRef = { type: "team", id: "g1" };
	const resource: ResourceRef = { type: "document", id: "d1" };
	const lab = await openLineageLab({
		label: "tenant-isolation",
		tenants: [left, right],
		teams: [left, right].flatMap((tenantId) => [
			{ tenantId, id: child.id },
			{ tenantId, id: parent.id },
		]),
		members: [left, right].map((tenantId) => ({ tenantId, teamId: child.id, userId: subject.id })),
		documents: [left, right].map((tenantId) => ({ tenantId, id: resource.id })),
		ancestors,
	});
	try {
		expect(await lab.activate(left)).toMatchObject({ status: "applied", effect: "activated" });
		expect(await lab.activate(right)).toMatchObject({ status: "applied", effect: "activated" });
		expect(await lab.link(left, child, parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
		expect(await lab.edgeCount(left)).toBe(1);
		expect(await lab.edgeCount(right)).toBe(0);
		expect(await lab.linkAs(subject, right, child, parent)).toMatchObject({ status: "denied" });
		expect(await lab.edgeCount(right)).toBe(0);
		for (const tenantId of [left, right]) {
			expect(
				await lab.sharing.forTenant({ tenantId, actor: lineageOwner }).execute({
					kind: "grantRole",
					resource,
					subject: parent,
					role: "document_viewer",
					idempotencyKey: `isolation-grant-${tenantId}`,
				}),
			).toMatchObject({ ok: true, code: "APPLIED" });
		}
		const reached = await lab.resolve(left, subject);
		expect(reached.ok).toBe(true);
		if (!reached.ok) return;
		expect(reached.groups.map(refText)).toEqual(["team:g0", "team:g1"]);
		const isolated = await lab.resolve(right, subject);
		expect(isolated.ok).toBe(true);
		if (!isolated.ok) return;
		expect(isolated.groups.map(refText)).toEqual(["team:g0"]);
		const allowed = await lab.sharing
			.forTenant({ tenantId: left, actor: subject })
			.authorize({ resource, action: "read" });
		expect(allowed.allowed).toBe(true);
		expect(allowed.decision?.matched?.via).toEqual(parent);
		const hidden = await lab.sharing
			.forTenant({ tenantId: right, actor: subject })
			.authorize({ resource, action: "read" });
		expect(hidden.allowed).toBe(false);
		expect(hidden.decision?.matched?.via).not.toEqual(parent);
		expect(subject).not.toEqual(lineageControl);
		expect(subject).not.toEqual(lineageOwner);
	} finally {
		await lab.close();
	}
});
