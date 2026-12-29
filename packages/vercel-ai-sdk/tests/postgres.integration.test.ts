/**
 * The two guarantees of an agent edit, on a real record in PostgreSQL (or PGlite) and through the
 * real AI SDK loop:
 *
 * 1. Access revoked while an approval is pending, or after it was given, stops the edit.
 * 2. An edit whose response was lost gives back its own receipt, also after access is revoked.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createToolSession, type ToolEditResult } from "@rolebook/ai";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { createApprovals, createGuardrails } from "@rolebook/guardrails";
import { tool } from "ai";
import { z } from "zod";
import {
	alice,
	AUDIENCE,
	createFixture,
	manager,
	owner,
	policy,
	postgresUrl,
	type Fixture,
} from "../../ai/tests/postgres-fixture.js";
import { guardTools } from "../src/index.js";
import { answer, ask, sdks } from "./sdk.js";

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

describe(`agent edits on ${postgresUrl ? "PostgreSQL" : "PGlite"}`, () => {
	let db: Fixture;
	beforeAll(async () => {
		db = await createFixture();
	}, 120_000);
	afterAll(() => db?.close(), 120_000);
	beforeEach(() => {
		db.errors.length = 0;
	});

	const approvals = (tenant: string) =>
		createApprovals({ store: db.approvalStore, guardrails, tenant });

	/** One request's tools for one document. `access.held` is the application's own role record. */
	async function setup(withApproval: boolean) {
		const doc = await db.document();
		const bound = await db.bind(doc.run);
		const access = { held: true };
		const tools = () =>
			guardTools(
				{
					renameDocument: tool({
						description: "Rename a document",
						inputSchema: z.object({ id: z.string(), title: z.string() }),
					}),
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
											scope: { resource: doc.resource, appliesTo: "self" as const },
										},
									]
								: [],
							run: { owner: alice, audience: AUDIENCE, bound },
						}),
					...(withApproval ? { guardrails, approvals } : {}),
					invocations: db.invocations,
					onInternalError: (error) => db.errors.push(error),
					bindings: {
						renameDocument: {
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
				},
			);
		const call = {
			toolName: "renameDocument",
			toolCallId: `call-${doc.id}`,
			input: { id: doc.id, title: "Final" },
		};
		const pending = async () => {
			const rows = await approvals("tenant").list({ status: "pending" });
			return rows.filter((request) => request.resource.id === doc.id);
		};
		const approve = async () => {
			const [request] = await pending();
			if (!request) throw new Error("No request is waiting");
			await approvals("tenant").approve({ requestId: request.id, actor: { subject: manager } });
			return request;
		};
		return { doc, access, tools, call, pending, approve };
	}
	const DRAFT = { version: "1", title: "Draft", secret: "salary: 100" };
	const FINAL = { version: "2", title: "Final", secret: "salary: 100" };
	const run = (tools: object, call: { toolCallId: string; input: unknown }) =>
		(tools as any).renameDocument.execute(call.input, {
			toolCallId: call.toolCallId,
			messages: [],
		}) as Promise<ToolEditResult<{ receiptId: string }>>;

	for (const [name, sdk] of sdks) {
		describe(name, () => {
			test("commits an approved edit once", async () => {
				const { doc, tools, call, pending, approve } = await setup(true);
				const before = await db.receipts();
				const asked = await sdk({ tools: tools(), messages: ask(), call });
				expect(asked.approvals).toHaveLength(1);
				expect(await db.row(doc.id)).toEqual(DRAFT);
				// The SDK answer alone gives no authority: the manager has not answered yet.
				const early = await sdk({ tools: tools(), messages: answer(asked, true) });
				expect(early.prompt).toContain("needs an approval that has not been given");
				expect(await db.row(doc.id)).toEqual(DRAFT);
				expect(await pending()).toHaveLength(1);

				expect((await approve()).reason).toContain('"title":"Final"');
				const done = await sdk({ tools: tools(), messages: answer(asked, true) });
				expect(done.prompt).toContain('"status":"committed"');
				expect(done.prompt).not.toContain("receiptId");
				expect(await db.row(doc.id)).toEqual(FINAL);
				expect(await db.receipts()).toBe(before + 1);
			}, 60_000);

			for (const [when, approveFirst] of [
				["while the approval is pending", false],
				["after the approval was given", true],
			] as const)
				test(`guarantee 1: a run stopped ${when} leaves the row unchanged`, async () => {
					const { doc, tools, call, approve } = await setup(true);
					const before = await db.receipts();
					const asked = await sdk({ tools: tools(), messages: ask(), call });
					expect(asked.approvals).toHaveLength(1);
					if (approveFirst) await approve();
					expect(await db.runs.stop(owner, doc.run)).toEqual({ ok: true, code: "APPLIED" });
					if (!approveFirst) await approve();
					const resumed = await sdk({ tools: tools(), messages: answer(asked, true) });
					expect(resumed.prompt).toContain("This tool call is not allowed.");
					expect(resumed.prompt).not.toContain('"status":"committed"');
					expect(await db.row(doc.id)).toEqual(DRAFT);
					expect(await db.receipts()).toBe(before);
				}, 60_000);

			test("guarantee 2: a repeated turn returns the first receipt after revocation", async () => {
				const { doc, access, tools, call, approve } = await setup(true);
				const before = await db.receipts();
				const asked = await sdk({ tools: tools(), messages: ask(), call });
				await approve();
				const history = answer(asked, true);
				// The turn commits. Its response never reaches the caller, who only has `history`.
				const lost = await sdk({ tools: tools(), messages: history });
				expect(lost.prompt).toContain('"status":"committed"');
				expect(await db.runs.stop(owner, doc.run)).toEqual({ ok: true, code: "APPLIED" });
				access.held = false;
				const repeated = await sdk({ tools: tools(), messages: history });
				expect(repeated.prompt).toContain('"status":"recovered"');
				expect(await db.row(doc.id)).toEqual(FINAL);
				expect(await db.receipts()).toBe(before + 1);
			}, 60_000);
		});
	}

	test("guarantee 1: only the commit transaction sees the revocation, and it refuses", async () => {
		const { doc, tools, call, approve } = await setup(true);
		const [, sdk] = sdks[0] as (typeof sdks)[number];
		const asked = await sdk({ tools: tools(), messages: ask(), call });
		await approve();
		// The application's role record and the run still say yes. Only the locked rows say no.
		await db.loseOwnership(doc.id);
		const before = await db.receipts();
		await expect(run(tools(), call)).rejects.toMatchObject({ code: "REFUSED" });
		const resumed = await sdk({ tools: tools(), messages: answer(asked, true) });
		expect(resumed.prompt).toContain("This tool call is not allowed.");
		expect(await db.row(doc.id)).toEqual(DRAFT);
		expect(await db.receipts()).toBe(before);
	}, 60_000);

	test("guarantee 2: the exact receipt comes back, once, after every kind of revocation", async () => {
		const { doc, access, tools, call } = await setup(false);
		const before = await db.receipts();
		const first = await run(tools(), call);
		expect(first.status).toBe("committed");
		// The run is stopped, but the user's own access stays: the update replays.
		await db.runs.stop(owner, doc.run);
		expect(await run(tools(), call)).toEqual({ status: "replayed", receipt: first.receipt });
		// The user loses access too: the saved attempt handle recovers.
		access.held = false;
		expect(await run(tools(), call)).toEqual({ status: "recovered", receipt: first.receipt });
		// The same call ID with other input is another change, and gets nothing.
		await expect(
			run(tools(), { ...call, input: { id: doc.id, title: "Other" } }),
		).rejects.toMatchObject({ code: "APPROVAL_MISMATCH" });
		expect(await db.row(doc.id)).toEqual(FINAL);
		expect(await db.receipts()).toBe(before + 1);
	}, 60_000);

	test("guarantee 2: a lost COMMIT answer settles as the committed edit", async () => {
		const { doc, access, tools, call } = await setup(false);
		const before = await db.receipts();
		// The invocation store commits single statements, so the next COMMIT is the edit's own.
		db.loseNextCommitAnswer();
		const settled = await run(tools(), call);
		expect(settled.status).toBe("replayed");
		expect(String(db.errors.splice(0))).toContain("PostgresCommitOutcomeUnknownError");
		await db.runs.stop(owner, doc.run);
		access.held = false;
		expect(await run(tools(), call)).toEqual({ status: "recovered", receipt: settled.receipt });
		expect(await db.row(doc.id)).toEqual(FINAL);
		expect(await db.receipts()).toBe(before + 1);
	}, 60_000);

	test("an approval covers the version that was read, not a later one", async () => {
		const { doc, tools, call, approve } = await setup(true);
		const [, sdk] = sdks[0] as (typeof sdks)[number];
		const asked = await sdk({ tools: tools(), messages: ask(), call });
		await approve();
		await db.executor.query("UPDATE document SET version='7', title='Newer' WHERE id=$1", [doc.id]);
		const resumed = await sdk({ tools: tools(), messages: answer(asked, true) });
		expect(resumed.prompt).toContain("was not saved and never will be");
		expect(await db.row(doc.id)).toEqual({ ...DRAFT, version: "7", title: "Newer" });
	}, 60_000);
});
