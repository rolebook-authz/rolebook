/**
 * Bound listing cursors (Freeze B): a cursor binds deployment, tenant, actor, the actor's binding
 * generation and the scope facts; a change to any of them, or a cursor from elsewhere, is refused.
 */
import { describe, expect, test } from "bun:test";
import type { ResourceRef } from "@rolebook/core";
import { rejection } from "./tenancy-contract.js";
import {
	mandate,
	OTHER_TENANT,
	type SqliteWorld,
	TENANT,
	USERS,
	withSqliteWorld,
} from "./tenancy-fixture.js";

type Lister = {
	listAccessible(input: object): Promise<{
		readonly resources: readonly { readonly resource: ResourceRef }[];
		readonly nextCursor?: string;
	}>;
};

const first = { type: "document", action: "read", limit: 1 };
const lister = async (world: SqliteWorld, actor: string, tenant = TENANT) =>
	(await world.sharing(actor, tenant)) as unknown as Lister;

async function seeded(world: SqliteWorld, tenant = TENANT): Promise<void> {
	for (const id of ["c1", "c2", "c3"]) await world.createDocument(id, USERS.owner, tenant);
}

describe.each(["single", "membership-table"] as const)("bound cursors: sqlite %s", (mode) => {
	test("a cursor continues the same actor's listing, page by page", () =>
		withSqliteWorld({ mode }, async (world) => {
			await seeded(world);
			const owner = await lister(world, USERS.owner);
			const ids: string[] = [];
			let cursor: string | undefined;
			do {
				const page = await owner.listAccessible({ ...first, ...(cursor ? { cursor } : {}) });
				ids.push(...page.resources.map((entry) => entry.resource.id));
				cursor = page.nextCursor;
			} while (cursor !== undefined);
			expect(ids).toEqual(["c1", "c2", "c3"]);
		}));

	test("another actor's cursor and a legacy or malformed cursor are refused", () =>
		withSqliteWorld({ mode }, async (world) => {
			await seeded(world);
			const owner = await lister(world, USERS.owner);
			const page = await owner.listAccessible(first);
			const member = await lister(world, USERS.member);
			const foreign = await rejection(member.listAccessible({ ...first, cursor: page.nextCursor }));
			expect(foreign.code).toBe("INVALID_CURSOR");
			for (const cursor of ["AAAA", "legacy-cursor", `${page.nextCursor}x`])
				expect((await rejection(owner.listAccessible({ ...first, cursor }))).code).toBe(
					"INVALID_CURSOR",
				);
		}));

	test("a changed restore epoch or tenant counter invalidates every cursor", async () => {
		let facts = { restoreEpoch: "epoch-1", tenantCounter: "1" };
		let snapshotReads = 0;
		await withSqliteWorld(
			{
				mode,
				seams: {
					// The seam reads through the statement it is given (the page's own snapshot).
					scopeFacts: () => async (run) => {
						const answer = await run("SELECT 1 AS one", []);
						if (Array.isArray(answer.rows) && answer.rows.length === 1) snapshotReads++;
						return facts;
					},
				},
			},
			async (world) => {
				await seeded(world);
				const owner = await lister(world, USERS.owner);
				const page = await owner.listAccessible(first);
				expect(
					(await owner.listAccessible({ ...first, cursor: page.nextCursor })).resources,
				).toHaveLength(1);
				facts = { restoreEpoch: "epoch-2", tenantCounter: "1" };
				expect(
					(await rejection(owner.listAccessible({ ...first, cursor: page.nextCursor }))).code,
				).toBe("INVALID_CURSOR");
				facts = { restoreEpoch: "epoch-1", tenantCounter: "2" };
				expect(
					(await rejection(owner.listAccessible({ ...first, cursor: page.nextCursor }))).code,
				).toBe("INVALID_CURSOR");
				facts = { restoreEpoch: "epoch-1", tenantCounter: "1" };
				expect(
					(await owner.listAccessible({ ...first, cursor: page.nextCursor })).resources,
				).toHaveLength(1);
			},
		);
		expect(snapshotReads).toBeGreaterThan(0);
	});

	test("a reconciled binding generation invalidates the old admission and its cursors", () =>
		withSqliteWorld({ mode }, async (world) => {
			await seeded(world);
			// The member lists through grants: an owner is never replaced (`owned`).
			const owner = await lister(world, USERS.owner);
			for (const id of ["c1", "c2", "c3"])
				await (owner as unknown as { execute(command: object): Promise<unknown> }).execute({
					kind: "grantRole",
					resource: { type: "document", id },
					subject: { type: "user", id: USERS.member },
					role: "viewer",
					idempotencyKey: `g-${id}`,
				});
			const member = await lister(world, USERS.member);
			const page = await member.listAccessible(first);
			// The reconciler rebinds the member at the next generation (a replaced incarnation).
			const replace =
				mode === "single"
					? { oldU: `inc-${USERS.member}`, nextU: "inc-again" }
					: { oldM: `tenure-${USERS.member}`, nextM: "tenure-again" };
			if (mode === "single") await world.writer.setIncarnation(USERS.member, "inc-again");
			else await world.writer.rejoin(USERS.member, TENANT, "tenure-again");
			const request = mandate({
				subjectId: USERS.member,
				intent: "replace",
				sessionsInvalidated: mode === "single",
				...replace,
			});
			expect(await world.operator.reconcile("start", request)).toEqual({ status: "blocked" });
			// The replaced generation's grants are cleaned through the kit before the rebind.
			let step = await world.operator.reconcile("step", request);
			for (let i = 0; i < 4 && step.status === "progress"; i++)
				step = await world.operator.reconcile("step", request);
			expect(step).toEqual({ status: "blocked" });
			expect(await world.operator.reconcile("finish", request)).toEqual({ status: "rebound" });
			// The old admission pinned generation 1: every call fails closed.
			expect((await rejection(member.listAccessible(first))).code).toBe("EVIDENCE_MISSING");
			const again = await lister(world, USERS.member);
			expect(
				(await again.listAccessible({ type: "document", action: "read", limit: 10 })).resources,
			).toEqual([]);
			expect(
				(await rejection(again.listAccessible({ ...first, cursor: page.nextCursor }))).code,
			).toBe("INVALID_CURSOR");
		}));

	if (mode === "membership-table")
		test("a cursor from another tenant is refused", () =>
			withSqliteWorld({ mode }, async (world) => {
				await seeded(world);
				await seeded(world, OTHER_TENANT);
				const acme = await lister(world, USERS.owner);
				const page = await acme.listAccessible(first);
				const globex = await lister(world, USERS.owner, OTHER_TENANT);
				expect(
					(await globex.listAccessible({ type: "document", action: "read", limit: 10 })).resources,
				).toHaveLength(3);
				expect(
					(await rejection(globex.listAccessible({ ...first, cursor: page.nextCursor }))).code,
				).toBe("INVALID_CURSOR");
			}));
});
