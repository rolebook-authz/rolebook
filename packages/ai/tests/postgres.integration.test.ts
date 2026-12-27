/** The engine alone against a real commit transaction, in PostgreSQL or PGlite. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { createApprovals, createGuardrails } from "@rolebook/guardrails";
import { createToolEngine } from "../src/adapter.js";
import { createToolSession } from "../src/index.js";
import {
	alice,
	AUDIENCE,
	createFixture,
	manager,
	owner,
	policy,
	postgresUrl,
	type Fixture,
} from "./postgres-fixture.js";

const guardrails = createGuardrails({
	format: "rolebook.guardrails/1",
	policies: [
		{
			id: "edits",
			name: "Edits need a manager",
			status: "enforced",
			when: [{ field: "permission", operator: "isAnyOf", values: ["document:edit"] }],
			effect: {
				type: "requireApproval",
				approvers: [manager],
				requestTtlSeconds: 600,
				grantTtlSeconds: 600,
			},
		},
	],
});
const DRAFT = { version: "1", title: "Draft", secret: "salary: 100" };
const FINAL = { version: "2", title: "Final", secret: "salary: 100" };

describe(`engine edits on ${postgresUrl ? "PostgreSQL" : "PGlite"}`, () => {
	let db: Fixture;
	beforeAll(async () => {
		db = await createFixture();
	}, 120_000);
	afterAll(() => db?.close(), 120_000);
	beforeEach(() => {
		db.errors.length = 0;
	});

	async function setup(withApproval = false) {
		const doc = await db.document();
		const bound = await db.bind(doc.run);
		const access = { held: true };
		const approvals = (tenant: string) =>
			createApprovals({ store: db.approvalStore, guardrails, tenant });
		// A new engine for each request, as a server makes one. Only the database is shared.
		const engine = () =>
			createToolEngine(
				["rename"],
				{
					rename: {
						permission: "document:edit",
						resource: async ({ id }) =>
							(await db.row(id)) && trustedResource({ type: "document", id }, []),
						edit: async ({ id, title }, resource) => {
							const version = Number((await db.row(id))?.version);
							return {
								resource: resource.ref,
								action: "edit",
								incarnationId: doc.incarnationId,
								expectedVersion: String(version),
								postVersion: String(version + 1),
								patch: { title },
							};
						},
					},
				},
				{
					authorizer: createAuthorizer(policy),
					session: () =>
						createToolSession({
							tenantId: "tenant",
							subject: alice,
							principals: [],
							context: {},
							assignments: access.held
								? [
										{
											subject: alice,
											role: "owner",
											scope: { resource: doc.resource, appliesTo: "self" },
										},
									]
								: [],
							run: { owner: alice, audience: AUDIENCE, bound },
						}),
					...(withApproval ? { guardrails, approvals } : {}),
					invocations: db.invocations,
					onInternalError: (error) => db.errors.push(error),
				},
			);
		const call = { toolName: "rename", toolCallId: `call-${doc.id}` };
		const input = { id: doc.id, title: "Final" };
		return {
			doc,
			access,
			approvals,
			ask: () => engine().approval(call, input, {}),
			check: () => engine().check(call, input),
			run: () => engine().execute(call, input, {}),
		};
	}

	test("an approved edit commits once, and an approval gives a stopped run nothing", async () => {
		for (const stopped of [false, true]) {
			const { doc, approvals, ask, run } = await setup(true);
			const before = await db.receipts();
			expect(await ask()).toMatchObject({ type: "user-approval" });
			await expect(run()).rejects.toMatchObject({ code: "APPROVAL_REQUIRED" });
			const pending = await approvals("tenant").list({ status: "pending" });
			const request = pending.find(({ resource }) => resource.id === doc.id);
			await approvals("tenant").approve({
				requestId: request?.id ?? "",
				actor: { subject: manager },
			});
			if (stopped) {
				expect(await db.runs.stop(owner, doc.run)).toEqual({ ok: true, code: "APPLIED" });
				await expect(run()).rejects.toMatchObject({ code: "REFUSED" });
			} else expect(await run()).toMatchObject({ status: "committed" });
			expect(await db.row(doc.id)).toEqual(stopped ? DRAFT : FINAL);
			expect(await db.receipts()).toBe(before + (stopped ? 0 : 1));
		}
	}, 60_000);

	test("access that only the locked rows deny stops the commit after a passing check", async () => {
		const { doc, check, run } = await setup();
		await db.loseOwnership(doc.id);
		const before = await db.receipts();
		await check();
		await expect(run()).rejects.toMatchObject({ code: "REFUSED" });
		expect(await db.row(doc.id)).toEqual(DRAFT);
		expect(await db.receipts()).toBe(before);
	}, 60_000);

	test("a lost COMMIT answer replays, and recovers after every access is gone", async () => {
		const { doc, access, run } = await setup();
		const before = await db.receipts();
		db.loseNextCommitAnswer();
		const settled = (await run()) as { status: string; receipt: unknown };
		expect(settled.status).toBe("replayed");
		expect(String(db.errors.splice(0))).toContain("PostgresCommitOutcomeUnknownError");
		await db.runs.stop(owner, doc.run);
		access.held = false;
		expect(await run()).toEqual({ status: "recovered", receipt: settled.receipt });
		expect(await db.row(doc.id)).toEqual(FINAL);
		expect(await db.receipts()).toBe(before + 1);
	}, 60_000);
});
