/**
 * ROLEBOOK-71 measurement (R8, D4): times prototype A (resolve, then the real Core) and prototype B
 * (the graph evaluator) on three stated shapes and prints the numbers. Not a test, no threshold,
 * not run in CI. Numbers are indicative only: both prototypes are unoptimized research code.
 *
 *   bun packages/sharing-testkit/prototypes/relationship/measure.ts
 */
import { execFileSync } from "node:child_process";
import { cpus, platform, release, totalmem } from "node:os";
import { definePolicy, type RolebookPolicy } from "@rolebook/core";
import { graphCheck, graphList } from "./graph.js";
import { list } from "./listing.js";
import {
	type CheckRequestSpec,
	createMeter,
	type GroupMembershipLink,
	type GroupParentLink,
	type ListRequestSpec,
	type ReadMeter,
	type Ref,
	type ResourceMembership,
	type World,
	type WorldGroup,
	type WorldResource,
} from "./model.js";
import { decide, resolve } from "./resolver.js";

export type MeasurementShape =
	| "lineage-depth-4-64-groups"
	| "ancestry-16-256-assignments"
	| "listing-10000-resources";

const T = "t1";
const user = (id: string): Ref => ({ type: "user", id });
const team = (id: string): Ref => ({ type: "team", id });
const resource = (type: string, id: string, parent?: Ref): WorldResource => ({
	type,
	id,
	tenant: T,
	incarnation: `${id}-1`,
	sharingRevision: 1,
	...(parent === undefined ? {} : { parent: { ...parent, version: 1 } }),
});
let linkCounter = 0;
const membership = (principal: Ref, role: string, on: Ref): ResourceMembership => ({
	id: `m${linkCounter++}`,
	version: 1,
	principal,
	role,
	resource: on,
});
const emptyWorld = (): World => ({
	tenants: [T],
	policyRevision: "p1",
	inheritingTypes: [],
	subjects: [{ ...user("alice"), tenant: T }],
	groups: [],
	groupMemberships: [],
	groupParents: [],
	resources: [],
	memberships: [],
});

const docsPolicy = definePolicy({
	version: "p1",
	resources: {
		workspace: { actions: ["read"] },
		folder: { parent: "workspace", actions: ["read"] },
		document: { parent: "folder", actions: ["read", "update"] },
	},
	roles: {
		document_viewer: {
			scope: "document",
			rules: [{ effect: "allow", permission: "document:read" }],
		},
		document_read_blocked: {
			scope: "document",
			rules: [{ effect: "deny", permission: "document:read" }],
		},
		folder_viewer: { scope: "folder", rules: [{ effect: "allow", permission: "document:read" }] },
	},
});

/** 64 groups: twelve chains of five (lineage depth 4) and one chain of four, each holding a role. */
function lineageShape(): { world: World; request: CheckRequestSpec; policy: RolebookPolicy } {
	const world = emptyWorld();
	const groups: WorldGroup[] = [];
	const groupMemberships: GroupMembershipLink[] = [];
	const groupParents: GroupParentLink[] = [];
	const memberships: ResourceMembership[] = [];
	const d1 = { type: "document", id: "d1" };
	for (let chain = 0; chain < 13; chain++) {
		const length = chain < 12 ? 5 : 4;
		for (let level = 0; level < length; level++) {
			const id = `c${chain}-${level}`;
			groups.push({ ...team(id), tenant: T, incarnation: `${id}-1` });
			memberships.push(membership(team(id), "document_viewer", d1));
			if (level === 0)
				groupMemberships.push({
					id: `gm-${id}`,
					version: 1,
					subject: user("alice"),
					group: team(id),
				});
			else
				groupParents.push({
					id: `gp-${id}`,
					version: 1,
					child: team(`c${chain}-${level - 1}`),
					parent: team(id),
				});
		}
	}
	return {
		world: {
			...world,
			groups,
			groupMemberships,
			groupParents,
			memberships,
			resources: [
				resource("workspace", "w1"),
				resource("folder", "f1", { type: "workspace", id: "w1" }),
				resource("document", "d1", { type: "folder", id: "f1" }),
			],
		},
		request: {
			kind: "check",
			tenant: T,
			subject: user("alice"),
			permission: "document:read",
			resource: d1,
		},
		policy: docsPolicy,
	};
}

/** 16 groups times a leaf and its first 15 ancestors of a 17-type chain: 256 assignments. */
function ancestryShape(): { world: World; request: CheckRequestSpec; policy: RolebookPolicy } {
	const resources: Record<string, { actions: string[]; parent?: string }> = {};
	const roles: Record<string, { scope: string; rules: { effect: "allow"; permission: string }[] }> =
		{};
	const chain: WorldResource[] = [];
	for (let level = 0; level <= 16; level++) {
		resources[`l${level}`] =
			level === 16 ? { actions: ["read"] } : { parent: `l${level + 1}`, actions: ["read"] };
		roles[`r${level}`] = {
			scope: `l${level}`,
			rules: [{ effect: "allow", permission: "l0:read" }],
		};
		chain.push(
			resource(
				`l${level}`,
				`x${level}`,
				level < 16 ? { type: `l${level + 1}`, id: `x${level + 1}` } : undefined,
			),
		);
	}
	const world = emptyWorld();
	const groups: WorldGroup[] = [];
	const groupMemberships: GroupMembershipLink[] = [];
	const memberships: ResourceMembership[] = [];
	for (let n = 0; n < 16; n++) {
		groups.push({ ...team(`g${n}`), tenant: T, incarnation: `g${n}-1` });
		groupMemberships.push({
			id: `gm-${n}`,
			version: 1,
			subject: user("alice"),
			group: team(`g${n}`),
		});
		for (let level = 0; level < 16; level++)
			memberships.push(
				membership(team(`g${n}`), `r${level}`, { type: `l${level}`, id: `x${level}` }),
			);
	}
	return {
		world: {
			...world,
			inheritingTypes: ["l0"],
			resources: chain,
			groups,
			groupMemberships,
			memberships,
		},
		request: {
			kind: "check",
			tenant: T,
			subject: user("alice"),
			permission: "l0:read",
			resource: { type: "l0", id: "x0" },
		},
		policy: definePolicy({ version: "p1", resources, roles } as never),
	};
}

/** 10,000 documents in 100 folders; the subject reaches 10 folders, 100 documents, 10 denies. */
function listingShape(): { world: World; request: ListRequestSpec; policy: RolebookPolicy } {
	const resources: WorldResource[] = [resource("workspace", "w1")];
	const memberships: ResourceMembership[] = [];
	for (let folder = 0; folder < 100; folder++) {
		const f = { type: "folder", id: `f${folder}` };
		resources.push(resource("folder", f.id, { type: "workspace", id: "w1" }));
		if (folder % 10 === 0) memberships.push(membership(user("alice"), "folder_viewer", f));
		for (let doc = 0; doc < 100; doc++) {
			const id = `d${folder}-${doc}`;
			resources.push(resource("document", id, f));
			const d = { type: "document", id };
			if (doc === 1) memberships.push(membership(user("alice"), "document_viewer", d));
			if (doc === 2 && folder % 10 === 0)
				memberships.push(membership(user("alice"), "document_read_blocked", d));
		}
	}
	return {
		world: { ...emptyWorld(), inheritingTypes: ["document"], resources, memberships },
		request: {
			kind: "list",
			tenant: T,
			subject: user("alice"),
			permission: "document:read",
			resourceType: "document",
		},
		policy: docsPolicy,
	};
}

function time(runs: number, work: () => unknown): { medianMs: number; runs: number } {
	work();
	const samples: number[] = [];
	for (let run = 0; run < runs; run++) {
		const start = performance.now();
		work();
		samples.push(performance.now() - start);
	}
	samples.sort((left, right) => left - right);
	return { medianMs: Number((samples[Math.floor(runs / 2)] as number).toFixed(3)), runs };
}

function commit(): string {
	try {
		return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	} catch {
		return "unknown";
	}
}

if (import.meta.main) {
	const cpu = cpus();
	console.log(
		`machine: ${cpu[0]?.model ?? "unknown"} x${cpu.length}, ${Math.round(totalmem() / 2 ** 30)} GiB, ${platform()} ${release()}`,
	);
	console.log(`runtime: Bun ${Bun.version}`);
	console.log(`commit: ${commit()}`);
	const rows: {
		shape: MeasurementShape;
		approach: string;
		medianMs: number;
		runs: number;
		answer: string;
		work: string;
	}[] = [];
	/** The rows one run examines and retains, from a separate counted run (not timed). */
	const work = (meter: ReadMeter) =>
		`links ${meter.linksExamined}/${meter.linksRetained}, groups ${meter.groupsRetained}, resources ${meter.resourcesExamined}, memberships ${meter.membershipsExamined}`;
	for (const [shape, build] of [
		["lineage-depth-4-64-groups", lineageShape],
		["ancestry-16-256-assignments", ancestryShape],
	] as const) {
		const { world, request, policy } = build();
		const a = (meter: ReadMeter = createMeter()) => {
			const resolution = resolve(world, request, policy, { meter });
			return resolution.status === "resolved"
				? decide(policy, resolution, request.permission).code
				: resolution.reason;
		};
		const b = (meter: ReadMeter = createMeter()) => {
			const decision = graphCheck(world, request, policy, {}, { meter });
			return decision.status === "decided" ? String(decision.allowed) : decision.reason;
		};
		const metered = (run: (meter: ReadMeter) => string) => {
			const meter = createMeter();
			return { answer: run(meter), work: work(meter) };
		};
		rows.push({
			shape,
			approach: "A resolve + Core check",
			...time(200, () => a()),
			...metered(a),
		});
		rows.push({ shape, approach: "B graph check", ...time(200, () => b()), ...metered(b) });
	}
	const listing = listingShape();
	const count = (result: { status: string; resources?: readonly string[]; reason?: string }) =>
		result.status === "listed" ? `${result.resources?.length} listed` : String(result.reason);
	const listA = (meter: ReadMeter = createMeter()) =>
		count(list(listing.world, listing.request, listing.policy, { meter }));
	const listB = (meter: ReadMeter = createMeter()) =>
		count(graphList(listing.world, listing.request, listing.policy, {}, { meter }));
	for (const [approach, run] of [
		["A resolve every resource + Core", listA],
		["B evaluate every resource", listB],
	] as const) {
		const meter = createMeter();
		const answer = run(meter);
		rows.push({
			shape: "listing-10000-resources",
			approach,
			...time(3, () => run()),
			answer,
			work: work(meter),
		});
	}
	console.table(rows);
}
