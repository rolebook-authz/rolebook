import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceRef } from "@rolebook/core";
import { storeTimeOf, useMonotonicClock } from "../src/grant-clock.js";
import * as guardrailsModule from "../src/index.js";
import {
	type ApprovalGrant,
	type ApprovalRequest,
	type Approvals,
	type ApprovalStore,
	createApprovals,
	createGuardrails,
	createMemoryApprovalStore,
} from "../src/index.js";
import { alice, bob, prodDeploys, service, set } from "./support.js";

type Load = (
	subject: ResourceRef,
	permission: string,
	resource: ResourceRef,
	reason: string,
) => Promise<readonly ApprovalGrant[]>;
const TABLE = Symbol.for("@rolebook/guardrails/matching-grants.v1");
const entryOf = (queue: object) =>
	(globalThis as unknown as Record<symbol, WeakMap<object, { version: number; load: Load }>>)[
		TABLE
	]?.get(queue);
const loadOf = (queue: Approvals) => entryOf(queue)?.load as Load;

const START = Date.parse("2026-11-05T10:00:00.000Z");
const iso = (seconds: number) => new Date(START + seconds * 1000).toISOString();
const guardrails = createGuardrails(set(prodDeploys));
const target = service("production").ref;

function row(id: string, over: Partial<ApprovalRequest> = {}): ApprovalRequest {
	return {
		id,
		tenant: "acme",
		key: id,
		policyId: "prod-deploys",
		terms: "sha256:terms",
		status: "approved",
		subject: alice,
		permission: "service:deploy",
		resource: target,
		ancestors: [{ type: "environment", id: "production" }],
		approvers: [bob],
		reason: "this call",
		createdAt: iso(-60),
		expiresAt: iso(900),
		grantTtlSeconds: 900,
		resolution: { by: bob, at: iso(-30), grantExpiresAt: iso(60) },
		...over,
	};
}

/** A queue over a memory store holding `rows`, oldest first, which counts the calls it gets. */
async function setup(rows: readonly ApprovalRequest[], over: Partial<ApprovalStore> = {}) {
	const memory = createMemoryApprovalStore({ clock: () => new Date(START) });
	for (const entry of rows)
		await memory.open(
			entry.key,
			() => entry,
			() => false,
		);
	const calls: string[] = [];
	const queries: unknown[] = [];
	const store: ApprovalStore = {
		...memory,
		now: () => {
			calls.push("now");
			return (over.now ?? memory.now)();
		},
		list: (query) => {
			calls.push("list");
			queries.push(query);
			return (over.list ?? memory.list)(query);
		},
		get: (id) => {
			calls.push("get");
			return memory.get(id);
		},
	};
	const queue = createApprovals({ store, guardrails, tenant: "acme" });
	const load = (reason = "this call", permission = "service:deploy", resource = target) =>
		loadOf(queue)(alice, permission, resource, reason);
	return { memory, queue, load, calls, queries };
}
const idsOf = (grants: readonly ApprovalGrant[]) => grants.map((grant) => grant.requestId);

let restore = () => {};
afterEach(() => {
	restore();
	restore = () => {};
});

describe("the registered lookup of the grants of one call", () => {
	test("returns only grants with the same permission, resource and reason, in one read", async () => {
		const { queue, load, calls, queries } = await setup([
			row("match-old"),
			row("permission", { permission: "service:delete" }),
			row("resource-id", { resource: { type: "service", id: "other" } }),
			row("resource-type", { resource: { type: "environment", id: target.id } }),
			row("reason", { reason: "another call" }),
			row("reason-prefix", { reason: "this call " }),
			row("no-reason", { reason: undefined as never }),
			row("subject", { subject: bob }),
			row("match-new"),
		]);
		const grants = await load();
		expect(idsOf(grants)).toEqual(["match-new", "match-old"]);
		expect(calls).toEqual(["now", "list"]);
		expect(queries).toEqual([
			{
				status: "approved",
				subject: alice,
				tenant: "acme",
				at: iso(0),
				grantLiveAt: iso(0),
				limit: 500,
			},
		]);
		expect(await load("no such call")).toEqual([]);
		expect(await load("this call", "service:read")).toEqual([]);
		expect(idsOf(await load("this call", "service:delete"))).toEqual(["permission"]);
		// The same grants as the public lookup, and no reason on any of them.
		const all = await queue.grantsFor(alice);
		expect(all).toHaveLength(8);
		expect(grants).toEqual(all.filter((grant) => grant.requestId.startsWith("match")));
		expect(grants.some((grant) => "reason" in grant)).toBe(false);
	});

	test("filters again what a careless store returns", async () => {
		const { resolution: _, ...unanswered } = row("unanswered");
		const rows = [
			row("live"),
			row("tenant", { tenant: "globex" }),
			row("pending", { status: "pending" }),
			row("rejected", { status: "rejected" }),
			unanswered,
			row("expired", { resolution: { by: bob, at: iso(-30), grantExpiresAt: iso(0) } }),
			row("no-expiry", { resolution: { by: bob, at: iso(-30) } }),
		];
		const { queue, load } = await setup([], { list: async () => rows });
		expect(idsOf(await load())).toEqual(["live"]);
		expect(idsOf(await queue.grantsFor(alice))).toEqual(["live"]);
	});

	test("reads a stored reason once, and only for the call's own operation", async () => {
		const reads: string[] = [];
		const changing = (id: string, over: Partial<ApprovalRequest> = {}) =>
			Object.defineProperty(row(id, over), "reason", {
				get: () => (reads.push(id) === 1 ? "this call" : "changed"),
			});
		const rows = [changing("match"), changing("other", { permission: "service:delete" })];
		const { queue, load } = await setup([], { list: async () => rows });
		expect(idsOf(await load())).toEqual(["match"]);
		expect(reads).toEqual(["match"]);
		await queue.grantsFor(alice);
		expect(reads).toEqual(["match"]);
	});

	test("copies the subject and the resource before the first wait", async () => {
		const { queue } = await setup([row("match")]);
		const subject = { ...alice };
		const resource = { ...target };
		const pending = loadOf(queue)(subject, "service:deploy", resource, "this call");
		subject.id = "bob";
		resource.id = "other";
		expect(idsOf(await pending)).toEqual(["match"]);
	});

	test("sees the newest 500 live grants, like the public lookup", async () => {
		const others = Array.from({ length: 499 }, (_, index) =>
			row(`other-${index}`, { reason: `call ${index}` }),
		);
		const inside = await setup([row("match"), ...others]);
		expect(idsOf(await inside.load())).toEqual(["match"]);
		const beyond = await setup([row("match"), ...others, row("newest", { reason: "newest" })]);
		expect(await beyond.load()).toEqual([]);
		expect(await beyond.queue.grantsFor(alice)).toHaveLength(500);
		expect(beyond.calls).toEqual(["now", "list", "now", "list"]);
	});

	test("returns frozen grants whose store time covers the whole lookup", async () => {
		let mono = 1_000;
		restore = useMonotonicClock(() => mono);
		const { load } = await setup([], {
			now: async () => {
				mono += 20_000;
				return new Date(START);
			},
			list: async () => {
				mono += 45_000;
				return [row("match")];
			},
		});
		const grants = await load();
		expect(Object.isFrozen(grants)).toBe(true);
		const [grant] = grants as [ApprovalGrant];
		expect(Object.isFrozen(grant)).toBe(true);
		expect(grant.readAt).toBe(iso(0));
		// The mark was taken before the store's time was asked for, so both waits count.
		expect(storeTimeOf(grant)).toBe(START + 65_000);
		expect(storeTimeOf(grant)).toBeGreaterThan(Date.parse(grant.expiresAt));
		expect(storeTimeOf({ ...grant })).toBeUndefined();
	});

	test("rejects with the store's own error", async () => {
		const broken = async () => {
			throw new Error("store down");
		};
		await expect((await setup([], { now: broken })).load()).rejects.toThrow("store down");
		await expect((await setup([], { list: broken })).load()).rejects.toThrow("store down");
	});
});

describe("the registration", () => {
	test("is frozen, versioned and leaves no trace on the queue or the exports", async () => {
		const { queue } = await setup([]);
		const entry = entryOf(queue);
		expect(entry).toEqual({ version: 1, load: expect.any(Function) });
		expect(Object.isFrozen(entry)).toBe(true);
		expect(Object.isFrozen(queue)).toBe(true);
		expect(Object.getOwnPropertySymbols(queue)).toEqual([]);
		expect(Reflect.ownKeys(queue)).toEqual([
			"canApprove",
			"request",
			"requestMatching",
			"approve",
			"reject",
			"cancel",
			"get",
			"list",
			"grantsFor",
		]);
		expect(Object.keys(guardrailsModule).filter((name) => /match|load/i.test(name))).toEqual([]);
	});

	test("belongs to the exact queue object, not to a copy, a proxy or a child", async () => {
		const { queue } = await setup([]);
		for (const other of [{ ...queue }, new Proxy(queue, {}), Object.create(queue)])
			expect(entryOf(other)).toBeUndefined();
	});

	test("is shared by two copies of the package", async () => {
		const directory = mkdtempSync(join(tmpdir(), "guardrails-copy-"));
		const source = join(import.meta.dir, "../src");
		for (const file of readdirSync(source)) copyFileSync(join(source, file), join(directory, file));
		try {
			const { queue } = await setup([]);
			const other = (await import(join(directory, "index.ts"))) as typeof guardrailsModule;
			expect(other.createApprovals).not.toBe(createApprovals);
			const store = createMemoryApprovalStore({ clock: () => new Date(START) });
			await store.open(
				"match",
				() => row("match"),
				() => false,
			);
			const elsewhere = other.createApprovals({ store, guardrails, tenant: "acme" });
			const grants = await loadOf(elsewhere)(alice, "service:deploy", target, "this call");
			expect(idsOf(grants)).toEqual(["match"]);
			// This copy recognizes the grant, and loading the other one kept its registrations.
			expect(storeTimeOf(grants[0])).toBeGreaterThanOrEqual(START);
			expect(entryOf(queue)?.version).toBe(1);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
