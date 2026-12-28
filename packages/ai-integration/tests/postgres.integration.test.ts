/** One edit call through every adapter, over one database: PostgreSQL, or PGlite without a server. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createToolSession } from "@rolebook/ai";
import { createAuthorizer, trustedResource } from "@rolebook/core";
import { guardMcpHandlers } from "@rolebook/mcp";
import { guardTanStackTools } from "@rolebook/tanstack-ai";
import { guardTools } from "@rolebook/vercel-ai-sdk";
import {
	alice,
	AUDIENCE,
	createFixture,
	owner,
	policy,
	postgresUrl,
	type Fixture,
} from "../../ai/tests/postgres-fixture.js";

describe(`cross-adapter edits on ${postgresUrl ? "PostgreSQL" : "PGlite"}`, () => {
	let db: Fixture;
	beforeAll(async () => {
		db = await createFixture();
	}, 120_000);
	afterAll(() => db?.close(), 120_000);
	beforeEach(() => {
		db.errors.length = 0;
	});

	async function setup() {
		const doc = await db.document();
		const bound = await db.bind(doc.run);
		const access = { held: true };
		const options = {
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
			invocations: db.invocations,
			onInternalError: (error: unknown) => void db.errors.push(error),
			bindings: {
				rename: {
					permission: "document:edit",
					resource: async ({ id }: any) =>
						(await db.row(id)) && trustedResource({ type: "document", id }, []),
					edit: async ({ id, title }: any) => {
						const version = Number((await db.row(id))?.version);
						return {
							resource: { type: "document", id },
							action: "edit",
							incarnationId: doc.incarnationId,
							expectedVersion: String(version),
							postVersion: String(version + 1),
							patch: { title },
						};
					},
				},
			},
		};
		const input = { id: doc.id, title: "Final" };
		const toolCallId = `call-${doc.id}`;
		const adapters: Record<string, () => Promise<any>> = {
			vercel: () =>
				(guardTools({ rename: {} } as any, options as any) as any).rename.execute(input, {
					toolCallId,
					messages: [],
				}),
			tanstack: () =>
				(
					guardTanStackTools(
						[{ __toolSide: "definition", name: "rename", description: "" }] as any,
						options as any,
					).tools[0] as any
				).execute(input, { toolCallId }),
			mcp: async () => {
				const guarded = guardMcpHandlers({}, { ...options, callId: () => toolCallId });
				const result: any = await guarded.rename?.(input, {});
				return result.structuredContent;
			},
		};
		return { doc, access, adapters };
	}

	for (const first of ["vercel", "tanstack", "mcp"])
		test(`an edit that ${first} commits is replayed and recovered by the others, once`, async () => {
			const { doc, access, adapters } = await setup();
			const before = await db.receipts();
			const { [first]: commit, ...others } = adapters;
			// The database commits, but the answer is lost. One repeat settles it.
			db.loseNextCommitAnswer();
			expect(await commit?.()).toMatchObject({ status: "replayed" });
			for (const repeat of Object.values(others))
				expect(await repeat()).toMatchObject({ status: "replayed" });
			await db.runs.stop(owner, doc.run);
			access.held = false;
			for (const repeat of Object.values(adapters))
				expect(await repeat()).toMatchObject({ status: "recovered" });
			expect(await db.row(doc.id)).toMatchObject({ version: "2", title: "Final" });
			expect(await db.receipts()).toBe(before + 1);
		}, 60_000);

	test("access that only the database has lost stops every adapter", async () => {
		const { doc, adapters } = await setup();
		await db.loseOwnership(doc.id);
		const before = await db.receipts();
		await expect(adapters.vercel?.()).rejects.toMatchObject({ code: "REFUSED" });
		await expect(adapters.tanstack?.()).rejects.toMatchObject({ code: "REFUSED" });
		expect(await adapters.mcp?.()).toBeUndefined();
		expect(await db.row(doc.id)).toMatchObject({ version: "1", title: "Draft" });
		expect(await db.receipts()).toBe(before);
	}, 60_000);
});
