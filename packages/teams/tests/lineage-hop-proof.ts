/**
 * Shared checks for the frozen four-hop and five-hop cases.
 *
 * The caller opens the public adapter, team directory, and Core sharing. This file only
 * asserts that surface. It is not a second graph implementation.
 */
import { expect } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { HierarchyUnavailableError, type TenantPrincipal } from "@rolebook/sharing";
import { CAPABILITIES } from "../../sharing-testkit/prototypes/relationship-acceptance/capabilities.js";
import {
	FIVE_HOP_CASE_ID,
	FOUR_HOP_CASE_ID,
	type FrozenLineageHopCase,
	type FrozenRef,
	frozenLineageHopCases,
} from "../../sharing-testkit/prototypes/relationship-acceptance/lineage-hop-cases.js";
import type { resolveTeamLineage } from "../src/index.js";
import type { LineageLab } from "./lineage-lab.js";
import { lineageControl, lineageOwner } from "./lineage-lab.js";

export const LINEAGE_HOP_TENANT = "a71";

export interface LineageHopEngine {
	readonly profileId: string;
	readonly sharing: LineageLab["sharing"];
	activate(tenantId: string): Promise<unknown>;
	link(tenantId: string, child: ResourceRef, parent: ResourceRef): Promise<unknown>;
	linkAs(
		actor: ResourceRef,
		tenantId: string,
		child: ResourceRef,
		parent: ResourceRef,
	): Promise<unknown>;
	resolve(
		tenantId: string,
		subject: ResourceRef,
	): Promise<Awaited<ReturnType<typeof resolveTeamLineage>>>;
	identity(tenantId: string, subject: ResourceRef): Promise<TenantPrincipal>;
	graphState(tenantId: string): Promise<string | undefined>;
	edgeCount(tenantId: string): Promise<number>;
	generation(tenantId: string): Promise<string>;
	plantEdge(tenantId: string, child: ResourceRef, parent: ResourceRef): Promise<void>;
	listCandidates(tenantId: string, subject: ResourceRef): Promise<unknown>;
	readAccess(tenantId: string, resourceId: string, subject: ResourceRef): Promise<unknown>;
}

function refText(ref: FrozenRef): string {
	return `${ref.type}:${ref.id}`;
}

function compareId(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

function chain(entry: FrozenLineageHopCase): FrozenRef[] {
	const first = entry.lineage.parents[0];
	if (!first) throw new Error(`${entry.id} has no links`);
	return [first.child, ...entry.lineage.parents.map((link) => link.parent)];
}

/** Bun 1.4.2 blocks worker delivery inside `expect().rejects`. */
async function settled(operation: Promise<unknown>): Promise<unknown> {
	try {
		return await operation;
	} catch (error) {
		return error;
	}
}

/** Four parent links authorize; the fifth public link and a planted fifth row do not truncate. */
export async function proveFrozenLineageHops(engine: LineageHopEngine): Promise<void> {
	const hops = frozenLineageHopCases();
	const { four, five } = hops;
	const executed = [four.id, five.id];
	const capability = CAPABILITIES.find((entry) => entry.id === "sharing.group-lineage/1");
	if (capability?.status !== "delegated")
		throw new Error("sharing.group-lineage/1 is not delegated to these owner tests");
	expect(executed).toEqual([FOUR_HOP_CASE_ID, FIVE_HOP_CASE_ID]);
	expect(capability.cases).toEqual(executed);
	const tenant = LINEAGE_HOP_TENANT;
	expect(four.policyName).toBe("flat-org");
	expect(five.policyName).toBe("flat-org");
	expect(refText(four.subject)).toBe("user:alice");
	expect(four.permission).toBe("document:read");
	expect(four.assignment.appliesTo).toBe("self");
	expect(four.assignment.on).toEqual(four.resource);
	expect(five.assignment.on).toEqual(five.resource);
	expect(five.resource).toEqual(four.resource);
	expect(five.ancestors).toEqual(four.ancestors);
	expect(five.subject).toEqual(four.subject);
	expect(five.permission).toBe(four.permission);
	expect(four.lineage.parents).toHaveLength(4);
	expect(
		five.lineage.parents.slice(0, 4).map((link) => refText(link.child) + refText(link.parent)),
	).toEqual(four.lineage.parents.map((link) => refText(link.child) + refText(link.parent)));
	expect(five.lineage.direct).toEqual(four.lineage.direct);
	expect(four.principals.map(refText)).toEqual(chain(four).map(refText));
	const furthest = chain(four).at(-1);
	if (!furthest) throw new Error("four-hop chain is empty");
	expect(four.expected).toEqual({
		code: "ALLOWED",
		role: four.assignment.role,
		via: furthest,
	});
	expect(five.expected).toEqual({ unavailable: "lineage_depth_exceeded" });
	expect(four.subject).not.toEqual(lineageControl);
	expect(four.subject).not.toEqual(lineageOwner);

	const subject = four.subject;
	const resource = four.resource;
	const action = four.permission.slice(`${resource.type}:`.length);
	expect(four.permission).toBe(`${resource.type}:${action}`);
	if (resource.type !== "document") throw new Error("fixture resource");
	const document = { type: "document" as const, id: resource.id };
	if (action !== "read") throw new Error("fixture action");
	if (four.assignment.role !== "document_viewer" || five.assignment.role !== "document_viewer")
		throw new Error("fixture role");
	const allowed = four.expected;
	if (!("code" in allowed)) throw new Error("four-hop case is not an allow");
	const fifth = five.lineage.parents[4];
	if (!fifth) throw new Error("five-hop case has no fifth link");

	expect(await engine.activate(tenant)).toMatchObject({ status: "applied", effect: "activated" });
	expect(await engine.graphState(tenant)).toBe("active");
	for (const link of four.lineage.parents) {
		expect(await engine.link(tenant, link.child, link.parent)).toMatchObject({
			status: "applied",
			effect: "change",
		});
	}
	expect(await engine.edgeCount(tenant)).toBe(four.lineage.parents.length);

	const resolved = await engine.resolve(tenant, subject);
	expect(resolved.ok).toBe(true);
	if (!resolved.ok) return;
	expect(resolved.maxDepth).toBe(four.lineage.parents.length);
	expect(resolved.groups.map(refText)).toEqual(four.principals.map(refText));
	expect(resolved.direct.map(refText)).toEqual(four.lineage.direct.map(refText));
	const principal = await engine.identity(tenant, subject);
	expect(principal.eligible).toBe(true);
	expect(principal.groups?.map(refText)).toEqual(four.principals.map(refText));
	const lineageFact = principal.authorizationFacts?.find(
		(fact) => fact.values.profileId === engine.profileId && typeof fact.values.lineage === "string",
	);
	expect(lineageFact?.values.groupType).toBe("team");
	expect(lineageFact?.values.graph).toBe(await engine.generation(tenant));
	expect(lineageFact?.values.direct).toBe(
		JSON.stringify(four.lineage.direct.map((group) => group.id).sort(compareId)),
	);
	const encoded = JSON.parse(String(lineageFact?.values.lineage)) as unknown;
	expect(Array.isArray(encoded)).toBe(true);
	if (!Array.isArray(encoded)) return;
	expect(encoded.map((entry) => (entry as readonly string[])[0])).toEqual(
		four.principals.map((group) => group.id),
	);
	expect(
		principal.authorizationFacts
			?.filter((fact) => fact.group !== undefined)
			.map((fact) => fact.group?.id),
	).toEqual(four.principals.map((group) => group.id));

	expect(
		await engine.sharing.forTenant({ tenantId: tenant, actor: lineageOwner }).execute({
			kind: "grantRole",
			resource: document,
			subject: four.assignment.subject,
			role: "document_viewer",
			idempotencyKey: "a71-grant-ancestor",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
	const decision = await engine.sharing
		.forTenant({ tenantId: tenant, actor: subject })
		.authorize({ resource: document, action: "read" });
	expect(decision.allowed).toBe(true);
	expect(decision.decision?.code).toBe(allowed.code);
	expect(decision.decision?.matched).toMatchObject({
		effect: "allow",
		role: allowed.role,
		permission: four.permission,
		via: allowed.via,
	});

	expect(await engine.linkAs(subject, tenant, fifth.child, fifth.parent)).toMatchObject({
		status: "denied",
	});
	expect(await engine.link(tenant, fifth.child, fifth.parent)).toMatchObject({
		status: "refused",
		refusal: "depth_limit",
	});
	expect(await engine.edgeCount(tenant)).toBe(four.lineage.parents.length);
	expect(await engine.graphState(tenant)).toBe("active");
	const still = await engine.sharing
		.forTenant({ tenantId: tenant, actor: subject })
		.authorize({ resource: document, action: "read" });
	expect(still.decision?.matched).toMatchObject({ role: allowed.role, via: allowed.via });

	expect(
		await engine.sharing.forTenant({ tenantId: tenant, actor: lineageOwner }).execute({
			kind: "grantRole",
			resource: document,
			subject: five.assignment.subject,
			role: "document_viewer",
			idempotencyKey: "a71-grant-fifth",
		}),
	).toMatchObject({ ok: true, code: "APPLIED" });
	await engine.plantEdge(tenant, fifth.child, fifth.parent);
	expect(await engine.edgeCount(tenant)).toBe(five.lineage.parents.length);
	const invalid = await engine.resolve(tenant, subject);
	expect(invalid.ok).toBe(false);
	if (invalid.ok) return;
	expect(invalid.cause).toBe("graph_corrupt");
	expect(invalid.finding?.kind).toBe("depth_exceeded");
	const preflight = await settled(engine.identity(tenant, subject));
	expect(preflight).toBeInstanceOf(HierarchyUnavailableError);
	expect(preflight).toMatchObject({ reason: "graph_corrupt" });
	expect(await engine.graphState(tenant)).toBe("active");
	const read = await settled(
		engine.sharing
			.forTenant({ tenantId: tenant, actor: subject })
			.authorize({ resource: document, action: "read" }),
	);
	expect(read).toBeInstanceOf(HierarchyUnavailableError);
	expect(read).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "graph_corrupt" });
	expect(read).not.toHaveProperty("allowed", true);
	// Flat authorize resolves Teams lineage before the adapter read. That caller-owned
	// detection refuses the whole check and does not commit quarantine.
	expect(await engine.graphState(tenant)).toBe("active");
	const candidates = await settled(engine.listCandidates(tenant, subject));
	expect(candidates).toBeInstanceOf(HierarchyUnavailableError);
	expect(candidates).toMatchObject({ code: "HIERARCHY_UNAVAILABLE", reason: "graph_corrupt" });
	expect(candidates).not.toHaveProperty("candidates");
	// Both engines pass bootstrap integrity into the adapter. listCandidates is a checked
	// outer read, so fresh confirmation quarantines Gg after that transaction settles.
	// The wrapper authorize above stays caller-owned and leaves the graph active.
	expect(await engine.graphState(tenant)).toBe("quarantined");
	const adapterRead = await settled(engine.readAccess(tenant, resource.id, subject));
	expect(adapterRead).toBeInstanceOf(HierarchyUnavailableError);
	expect(adapterRead).toMatchObject({
		code: "HIERARCHY_UNAVAILABLE",
		reason: "graph_quarantined",
	});
	expect(adapterRead).not.toHaveProperty("allowed", true);
	expect(await engine.graphState(tenant)).toBe("quarantined");
}
