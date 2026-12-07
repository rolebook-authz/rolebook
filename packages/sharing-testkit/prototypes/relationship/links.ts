/**
 * ROLEBOOK-71 write invariant (R5, Q7, Q9): an in-memory link store that refuses a link closing a
 * cycle, crossing tenants, or naming a missing end, and the race that makes serialization
 * necessary. It designs no storage; it shows the property production storage must provide.
 * Test-only research code.
 */
import {
	type GroupParentLink,
	indexWorld,
	type Ref,
	refKey,
	type ResourceParentLink,
	type World,
} from "./model.js";

export type NewLink =
	| { readonly kind: "groupParent"; readonly link: GroupParentLink }
	| { readonly kind: "resourceParent"; readonly child: Ref; readonly parent: ResourceParentLink };

export type LinkWrite =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: "cycle" | "cross_tenant_link" | "dangling_link" };

/** Would adding `change` to `world` close a cycle, cross tenants, or dangle? Pure. */
export function checkLink(world: World, change: NewLink): LinkWrite {
	const index = indexWorld(world);
	if (change.kind === "groupParent") {
		const child = index.groups.get(refKey(change.link.child));
		const parent = index.groups.get(refKey(change.link.parent));
		if (child === undefined || parent === undefined) return { ok: false, reason: "dangling_link" };
		if (child.tenant !== parent.tenant) return { ok: false, reason: "cross_tenant_link" };
		// The new link closes a cycle exactly when the child is already reachable from the parent.
		const reached = new Set([refKey(parent)]);
		const pending = [refKey(parent)];
		while (pending.length > 0) {
			const key = pending.pop() as string;
			for (const link of world.groupParents) {
				if (refKey(link.child) !== key || reached.has(refKey(link.parent))) continue;
				reached.add(refKey(link.parent));
				pending.push(refKey(link.parent));
			}
		}
		return reached.has(refKey(child)) ? { ok: false, reason: "cycle" } : { ok: true };
	}
	const child = index.resources.get(refKey(change.child));
	const parent = index.resources.get(refKey(change.parent));
	if (child === undefined || parent === undefined) return { ok: false, reason: "dangling_link" };
	if (child.tenant !== parent.tenant) return { ok: false, reason: "cross_tenant_link" };
	let current: Ref | undefined = parent;
	const seen = new Set<string>();
	while (current !== undefined && !seen.has(refKey(current))) {
		if (refKey(current) === refKey(child)) return { ok: false, reason: "cycle" };
		seen.add(refKey(current));
		current = index.resources.get(refKey(current))?.parent;
	}
	return { ok: true };
}

export function applyLink(world: World, change: NewLink): World {
	if (change.kind === "groupParent")
		return { ...world, groupParents: [...world.groupParents, change.link] };
	return {
		...world,
		resources: world.resources.map((resource) =>
			refKey(resource) === refKey(change.child) ? { ...resource, parent: change.parent } : resource,
		),
	};
}

export interface WriteEvent {
	readonly step: "check" | "insert" | "refuse";
	readonly link: string;
}

const changeId = (change: NewLink) =>
	change.kind === "groupParent" ? change.link.id : `${change.child.type}:${change.child.id}`;

/**
 * A tiny store whose state changes only through its writers, with a lock for serialized writers
 * and an event log, so a test can pin the exact interleaving of checks and inserts (S71-3). The
 * `afterCheck` hook runs between a writer's check and its insert; the test controls it.
 */
export class LinkStore {
	#world: World;
	#tail: Promise<void> = Promise.resolve();
	readonly events: WriteEvent[] = [];

	constructor(world: World) {
		this.#world = world;
	}

	get world(): World {
		return this.#world;
	}

	async #write(change: NewLink, afterCheck: () => Promise<void>): Promise<LinkWrite> {
		const verdict = checkLink(this.#world, change);
		this.events.push({ step: "check", link: changeId(change) });
		await afterCheck();
		if (verdict.ok) this.#world = applyLink(this.#world, change);
		this.events.push({ step: verdict.ok ? "insert" : "refuse", link: changeId(change) });
		return verdict;
	}

	/** Check against the current state, wait, then insert without looking again. */
	addUnserialized(change: NewLink, afterCheck: () => Promise<void>): Promise<LinkWrite> {
		return this.#write(change, afterCheck);
	}

	/** Check and insert under one lock, so every writer sees each earlier accepted link. */
	addSerialized(change: NewLink, afterCheck: () => Promise<void>): Promise<LinkWrite> {
		const run = this.#tail.then(() => this.#write(change, afterCheck));
		this.#tail = run.then(() => undefined);
		return run;
	}
}
