/** A run that came from an approved mandate request is still held by the guardrails. */
import { expect, test } from "bun:test";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { createApprovals, createGuardrails } from "@rolebook/guardrails";
import { applyPostgresMigrations } from "@rolebook/sharing-postgres";
import {
	createPostgresMandateRequestMigrations,
	createPostgresMandateRequestStore,
} from "@rolebook/sharing-postgres/mandate-requests";
import { createMandateRequests } from "@rolebook/sharing/mandate-requests";
import { createToolEngine } from "../src/adapter.js";
import { createToolSession } from "../src/index.js";
import {
	agent,
	alice,
	AUDIENCE,
	createFixture,
	manager,
	owner,
	policy,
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

test("an issued mandate does not release a held edit, and a released edit is not a mandate", async () => {
	const db = await createFixture();
	try {
		const { schema } = db;
		await applyPostgresMigrations(db.executor, createPostgresMandateRequestMigrations({ schema }));
		const operations = [
			{
				profile: "managed.update",
				permission: "document:edit",
				fields: { resourceWide: false, exact: ["title"] },
			},
		] as const;
		const requests = createMandateRequests({
			authority: db.authority,
			store: createPostgresMandateRequestStore({ schema }),
			catalog: { operations, anchors: ["self"], maxRunTtlMs: 600_000 },
			requestTtlMs: 60_000,
			maxPendingPerRun: 1,
			onInternalError: (error) => db.errors.push(error),
		});
		const doc = await db.document();
		const ack = await requests.submit(
			{ ...doc.run, agent },
			{
				anchor: { resource: doc.resource, appliesTo: "self" },
				operations,
				expiresAt: Date.now() + 300_000,
			},
			"rename",
		);
		if (!ack.ok) throw new Error(ack.code);
		// The guardrail's approver decides held calls, never mandates.
		expect(
			await requests.decide({ tenantId: "tenant", actor: manager }, ack.requestId, "issue"),
		).toEqual({ ok: false, code: "REFUSED" });
		const decided = await requests.decide(owner, ack.requestId, "issue");
		if (!decided.ok || decided.decision !== "issue") throw new Error("Not issued");
		const bound = await db.bind(decided.run);

		const approvals = (tenant: string) =>
			createApprovals({ store: db.approvalStore, guardrails, tenant });
		const engine = createToolEngine(
			["rename"],
			{
				rename: {
					permission: "document:edit",
					resource: ({ id }) => trustedResource({ type: "document", id }, []),
					edit: ({ title }, resource) => ({
						resource: resource.ref,
						action: "edit",
						incarnationId: doc.incarnationId,
						expectedVersion: "1",
						postVersion: "2",
						patch: { title },
					}),
				},
			},
			{
				authorizer: createAuthorizer(policy),
				session: createToolSession({
					tenantId: "tenant",
					subject: alice,
					principals: [],
					context: {},
					assignments: [
						{
							subject: alice,
							role: "owner",
							scope: { resource: doc.resource, appliesTo: "self" },
						},
					],
					run: { owner: alice, audience: AUDIENCE, bound },
				}),
				guardrails,
				approvals,
				invocations: db.invocations,
				onInternalError: (error) => db.errors.push(error),
			},
		);
		const call = { toolName: "rename", toolCallId: "call-1" };
		const input = { id: doc.id, title: "Final" };
		expect(await engine.approval(call, input, {})).toMatchObject({ type: "user-approval" });
		await expect(engine.execute(call, input, {})).rejects.toMatchObject({
			code: "APPROVAL_REQUIRED",
		});
		expect(await db.row(doc.id)).toMatchObject({ version: "1", title: "Draft" });
		expect(await db.receipts()).toBe(0);

		const [held] = await approvals("tenant").list({ status: "pending" });
		await approvals("tenant").approve({
			requestId: held?.id ?? "",
			actor: { subject: manager },
		});
		expect(await engine.execute(call, input, {})).toMatchObject({ status: "committed" });
		expect(await db.row(doc.id)).toMatchObject({ version: "2", title: "Final" });
		expect(db.errors).toEqual([]);
	} finally {
		await db.close();
	}
}, 120_000);
